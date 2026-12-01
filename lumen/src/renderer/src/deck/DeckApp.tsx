import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DECK_DEFAULT_COLS,
  DECK_HIDE_MS,
  activeGroup,
  clampCols,
  deckCandidates,
  deckMoveAction,
  deckTabClick,
  onDeck,
  syncGroups,
  visibleGroups,
  type DeckGeometry
} from '@shared/deck'
import { api, useStore } from '../store'
import { findSub, useNav } from '../lib/nav'
import { subItem } from '../tv/data'
import { DeckTab } from './DeckTab'
import { DeckPanel, tileMetrics } from './DeckPanel'

// The dock: one tab per Deck group (a library subgroup of Lumen), with the platform's logo (DeckTab); the
// mouse over it opens the games panel below (DeckPanel), leaving both closes it after a moment (auto hide).
// New subgroups are added to the stored tabs by the main process (index.ts, scheduleDeckSync) — this page
// only shows them. One window holds the dock and the panel; the main process sizes and places it
// (deckGeometry), this page draws them where it says.

/** the panel closes this long after the mouse left the dock and the panel (deck_app._hide_timer) */
const HIDE_MS = DECK_HIDE_MS
/** zwijanie panelu z animacją (deck.css .deck-panelwrap.is-closing) — okno maleje dopiero po niej */
const CLOSE_MS = 170

/** minimalny odstęp ponowienia deck.expand przy open && !geo.expanded (normalny obieg IPC trwa kilka ms) */
const EXPAND_RETRY_MS = 300

/** one wheel notch → one tab; a touchpad's burst of wheel events is not a dozen notches */
const WHEEL_STEP_MS = 120
/** the active tab is saved once the wheel stops (deck_app._save_soon) */
const SAVE_MS = 600

export function DeckApp() {
  const settings = useStore((s) => s.settings)
  const loaded = useStore((s) => !!s.snapshot && !!s.prefs && !!s.settings)
  const nav = useNav()
  const deck = settings?.deck
  const [localActive, setLocalActive] = useState<string | null>(null)
  const lastStep = useRef(0)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [geo, setGeo] = useState<DeckGeometry | null>(null)
  const [open, setOpen] = useState(false)
  /** panel zjeżdża (animacja), zaraz się zamknie */
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const launchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** mysz poza dockiem i panelem (choć wciąż w oknie Decka — jest szersze niż one) */
  const outside = useRef(true)
  /** panel zamknięty ręcznie kliknięciem aktywnej zakładki — ruch myszy po pasku nie otwiera go z powrotem aż do zejścia z paska */
  const closedOnDock = useRef(false)
  const expandSentAt = useRef(0)
  const warnedNoContent = useRef(false)
  /** columns changed with Ctrl + wheel, shown before the stored value comes back */
  const [localCols, setLocalCols] = useState<{ id: string; cols: number } | null>(null)
  /** columns are stored once the wheel stops — each stored change went to both windows and the settings file */
  const colsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** the panel's bottom edge is being dragged: leaving the panel then is not leaving it */
  const dragging = useRef<{ startY: number; startH: number; h: number; raf: number } | null>(null)
  /** aktualne close() dla timerów i zwinięcia z procesu głównego */
  const closeRef = useRef<() => void>(() => undefined)
  const collapseRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    const s = useStore.getState()
    const a = api()
    void a.library.get().then(s.setSnapshot)
    void a.library.series().then(s.setIgdb) // serie z IGDB: raz, potem tylko zmiany (onSeries)
    void a.prefs.get().then(s.setPrefs)
    void a.settings.get().then(s.setSettings)
    void a.deck.getGeometry().then((g) => g && setGeo(g))
    void a.jobs.get().then(s.setJobs) // pasek pobierania na kafelkach (etap 7)
    const offs = [
      a.library.onSnapshot(s.setSnapshot),
      a.library.onSeries(s.patchIgdb),
      a.prefs.onChange(s.setPrefs),
      a.settings.onChange(s.setSettings),
      a.art.onChanged(s.bumpArt),
      a.jobs.onChange(s.setJobs),
      a.deck.onGeometry(setGeo),
      a.deck.onCollapse(() => collapseRef.current())
    ]
    return () => {
      offs.forEach((off) => off())
      clearTimeout(saveTimer.current)
      clearTimeout(colsTimer.current)
      clearTimeout(hideTimer.current)
      clearTimeout(closeTimer.current)
      clearTimeout(launchTimer.current)
    }
  }, [])

  // the stored choice arrived (ours saved, or changed elsewhere): it wins over the local one
  const storedActive = deck?.activeGroup
  useEffect(() => setLocalActive(null), [storedActive])

  const candidates = useMemo(() => deckCandidates(nav), [nav])
  // shown at once, before the main process has stored the new tabs
  const groups = useMemo(() => (deck ? syncGroups(deck.groups, candidates) : []), [deck, candidates])
  const visible = useMemo(() => (deck ? visibleGroups({ ...deck, groups }, candidates) : []), [deck, groups, candidates])
  const active = deck ? activeGroup({ ...deck, activeGroup: localActive ?? deck.activeGroup }, visible) : undefined
  // each tab as the TV carousel describes its subgroup: logo of the platform (server), Steam, own group logo
  // (keyed on the shown ids: a settings change such as the active tab does not rebuild them)
  const systems = useStore((s) => s.snapshot?.emustart.systems)
  const shownIds = JSON.stringify(visible.map((g) => g.id))
  const tabs = useMemo(() => {
    const labels = new Map(candidates.map((c) => [c.id, c.label]))
    return (JSON.parse(shownIds) as string[]).map((id) => {
      const f = findSub(nav, id)
      return { id, label: labels.get(id) ?? id, sys: f ? subItem(f.group, f.sub, systems ?? []) : undefined }
    })
  }, [shownIds, nav, systems, candidates])

  const choose = (id: string, delay = 0): void => {
    setLocalActive(id)
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      if (id !== useStore.getState().settings?.deck.activeGroup) void api().settings.patch({ deck: { activeGroup: id } })
    }, delay)
  }

  // the active tab's games and their tiles; the panel asks the main process for the height they need
  const group = active
  const games = useMemo(() => (group ? (findSub(nav, group.id)?.sub.games ?? []).filter(onDeck) : []), [nav, group])
  const cols = group ? (localCols?.id === group.id ? localCols.cols : group.cols) : DECK_DEFAULT_COLS
  // the local columns give way only to the stored value that matches them (an older save arriving later
  // must not undo a newer notch) — or to another tab
  const storedCols = group?.cols
  useEffect(() => {
    setLocalCols((l) => (l && (l.id !== group?.id || l.cols === storedCols) ? null : l))
  }, [storedCols, group?.id])
  const content = geo && group && deck ? tileMetrics(geo.panel.width, cols, group.aspect, deck.showLabels, games.length).content : null
  useEffect(() => {
    if (content !== null) warnedNoContent.current = false
    if (open && content !== null) expandSentAt.current = Date.now()
    else expandSentAt.current = 0
    api().deck.expand(open && content !== null ? content : null)
  }, [open, content])

  const show = (fromMove = false): void => {
    clearTimeout(hideTimer.current)
    clearTimeout(closeTimer.current)
    clearTimeout(launchTimer.current)
    outside.current = false
    setClosing(false)
    setOpen(true)
    if (content === null) {
      if (!warnedNoContent.current) {
        warnedNoContent.current = true
        // zgłoszenie 2026-11-16: panel przestał się rozwijać — w logu widać, czego brakuje do policzenia jego wysokości
        console.warn(`[deck] panel bez wysokości: geometria ${geo ? 'jest' : 'brak'}, zakładka ${group ? group.id : 'brak'}, ustawienia ${deck ? 'są' : 'brak'}`)
      }
    } else if (open && (!fromMove || Date.now() - expandSentAt.current >= EXPAND_RETRY_MS)) {
      // gdy open już było true, efekt [open, content] się nie uruchomi — wysyłamy expand bezpośrednio,
      // żeby proces główny sprawdził rzeczywisty rozmiar okna (w.getBounds() vs lastWanted)
      if (geo && !geo.expanded) console.warn('[deck] panel otwarty, okno zwinięte — prośba o rozwinięcie ponowiona')
      expandSentAt.current = Date.now()
      api().deck.expand(content)
    }
  }
  /** zwinięcie panelu: z animacją (ustawienie „Animacje”) — okno Decka maleje dopiero po niej */
  const close = (): void => {
    clearTimeout(hideTimer.current)
    if (!open) return
    if (deck?.animations === false) return setOpen(false)
    setClosing(true)
    clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => {
      setOpen(false)
      setClosing(false)
    }, CLOSE_MS)
  }
  closeRef.current = () => {
    if (!dragging.current) close()
  }
  collapseRef.current = () => {
    if (dragging.current) return
    outside.current = true
    closedOnDock.current = false
    close()
  }
  const hideSoon = (): void => {
    clearTimeout(hideTimer.current)
    if (deck?.autoHide === false || dragging.current) return
    hideTimer.current = setTimeout(() => closeRef.current(), HIDE_MS)
  }
  // mysz w oknie Decka: otwiera panel również na samym mousemove nad paskiem (gdy okno zgubiło mouseenter),
  // a poza paskiem i panelem (przezroczysty margines okna) planuje zwinięcie
  const onMove = (e: React.MouseEvent): void => {
    if (!geo || dragging.current) return
    const keepClosed = (e.buttons & 1) !== 0 && closedOnDock.current ? true : closedOnDock.current
    const res = deckMoveAction(geo, e.clientX, e.clientY, open, closing, outside.current, keepClosed, content !== null)
    outside.current = !res.inside
    closedOnDock.current = (e.buttons & 1) !== 0 && closedOnDock.current ? true : res.closedOnDock
    if (res.action === 'show') show(true)
    else if (res.action === 'cancelHide') clearTimeout(hideTimer.current)
    else if (res.action === 'hideSoon') hideSoon()
  }
  const changeCols = useCallback(
    (n: number) => {
      if (!group) return
      const c = clampCols(n)
      const id = group.id
      setLocalCols({ id, cols: c })
      clearTimeout(colsTimer.current)
      colsTimer.current = setTimeout(() => void api().deck.group({ id, cols: c }), SAVE_MS)
    },
    [group]
  )

  const onWheel = (e: React.WheelEvent): void => {
    // deltaY 0: a sideways touchpad swipe or shift+wheel — not a tab change
    if (!visible.length || !e.deltaY || e.timeStamp - lastStep.current < WHEEL_STEP_MS) return
    lastStep.current = e.timeStamp
    const i = Math.max(0, visible.findIndex((g) => g.id === active?.id))
    choose(visible[(i + (e.deltaY > 0 ? 1 : visible.length - 1)) % visible.length].id, SAVE_MS)
  }

  const panelShown = Boolean(geo?.expanded && group && deck)
  useEffect(() => {
    if (panelShown || !dragging.current) return
    cancelAnimationFrame(dragging.current.raf)
    dragging.current = null
  }, [panelShown])

  // the panel's bottom edge: dragged, it sets the panel's largest height on this screen (stored on release)
  const onEdgeDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!geo || e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    clearTimeout(hideTimer.current)
    dragging.current = { startY: e.screenY, startH: geo.panel.height, h: geo.panel.height, raf: 0 }
  }
  const onEdgeMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragging.current
    if (!d) return
    d.h = Math.max(40, d.startH + e.screenY - d.startY)
    if (!d.raf)
      d.raf = requestAnimationFrame(() => {
        d.raf = 0
        if (dragging.current === d) api().deck.resizePanel(d.h, false)
      })
  }
  const onEdgeUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragging.current
    if (!d) return
    cancelAnimationFrame(d.raf)
    dragging.current = null
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* uchwyt już zwolniony */
    }
    api().deck.resizePanel(d.h, true)
  }

  const dock = geo?.dock
  return (
    <div
      className="deck-root"
      onMouseEnter={() => open && !outside.current && clearTimeout(hideTimer.current)}
      onMouseLeave={() => {
        outside.current = true
        closedOnDock.current = false
        hideSoon()
      }}
      onMouseMove={onMove}
    >
      <div
        className="deck-dock"
        style={dock ? { left: dock.x, top: dock.y, width: dock.width, height: dock.height } : undefined}
        onMouseEnter={(e) => {
          if (closedOnDock.current && e.buttons !== 0) return
          closedOnDock.current = false
          show()
        }}
        onWheel={onWheel}
        onContextMenu={(e) => {
          e.preventDefault()
          api().deck.menu()
        }}
      >
        {tabs.length && deck ? (
          tabs.map((t) => (
            <DeckTab
              key={t.id}
              sys={t.sys}
              label={t.label}
              active={t.id === active?.id}
              showLogos={deck.showLogos}
              // the open tab clicked again closes the panel (the only way when auto hide is off)
              onClick={() => {
                if (deckTabClick(t.id, active?.id, open, Boolean(geo?.expanded), closing) === 'close') {
                  closedOnDock.current = true
                  close()
                } else {
                  closedOnDock.current = false
                  choose(t.id)
                  show()
                }
              }}
            />
          ))
        ) : (
          <div className="deck-empty">{loaded ? 'Brak zakładek — wszystkie ukryte albo bez gier (prawy klik: menu)' : 'Biblioteka się wczytuje…'}</div>
        )}
      </div>
      {panelShown && geo && group && deck && (
        <div
          className={`deck-panelwrap ${deck.animations !== false ? 'is-anim' : ''} ${closing ? 'is-closing' : ''}`}
          style={{ position: 'absolute', left: geo.panel.x, top: geo.panel.y }}
        >
          <DeckPanel
            games={games}
            cols={cols}
            aspect={group.aspect}
            showLabels={deck.showLabels}
            width={geo.panel.width}
            height={geo.panel.height}
            onCols={changeCols}
            onLaunch={(g) => {
              api().deck.play(g.id)
              // odłożone za bieżący dblclick/mouseup: przy animations === false natychmiastowy setBounds(46px) zabierał okno spod kursora
              clearTimeout(launchTimer.current)
              launchTimer.current = setTimeout(() => closeRef.current(), 0)
            }}
          />
          <div
            className="deck-resize"
            title="Przeciągnij, żeby zmienić wysokość panelu"
            onPointerDown={onEdgeDown}
            onPointerMove={onEdgeMove}
            onPointerUp={onEdgeUp}
            onPointerCancel={onEdgeUp}
            onLostPointerCapture={onEdgeUp}
          />
        </div>
      )}
    </div>
  )
}
