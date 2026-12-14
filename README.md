# InkNote

A GoodNotes-style handwritten note taking web app, built in React + Vite + TypeScript.

## Screenshots

### Notebook Library
![InkNote Notebook Library](public/screenshots/notebook-library.png)

### Page Setup
![InkNote Page Setup](public/screenshots/page-setup.png)

### Notebook
![InkNote Notebook](public/screenshots/notebook.png)

## What's inside

- **Library** — grid of notebooks with generated covers. Create, rename, duplicate,
  delete, or **import a PDF** (each PDF page becomes an annotatable page). A search field
  (`Ctrl/Cmd+K` or `/`) narrows the grid as you type, chips filter it to **All** / **Starred** /
  **PDFs**, and the sort menu (last opened, date created, title A–Z) is remembered on this device.
  The star on a cover **pins a notebook to the top**. Delete moves a notebook to the **Trash**
  instead of destroying it: the note that follows offers **Undo**, and the Trash dialog can
  restore a notebook, delete it for good, or empty the whole bin.
- **Notebook editor** — three-layer canvas per page (template/PDF background, committed
  ink, live stroke), infinite-zoom canvas, page thumbnails, eight paper templates
  (blank / lined / grid / dotted / Cornell / staves / weekly / isometric), PNG export. A notebook
  opens **filled to the screen**: the
  page is as wide as the window and runs past its bottom edge, so no dead space sits around the
  paper — read down it the way a document reader scrolls, or press **Fit to screen** for the
  whole page (beside **Fill screen** next to the zoom controls).
- **Page setup** — every page can carry the paper it asks for: size (A6, A5, A4, A3, B5,
  Letter, Legal, Tabloid), portrait or landscape, paper colour (a ten-preset palette plus a
  custom picker) and template. Choose it in the New notebook dialog, or later from the
  **Page setup** button beside the page manager — for the page you are on or for every page
  at once. A notebook can mix paper (a landscape A5 sheet between A4 pages, say), pages added
  after a page inherit its setup, and the canvas, thumbnails and both exports each draw at
  the page's own size. A PDF's pages keep the document's geometry; a blank page inside such a
  notebook can still take any paper.
- **Pen engine** — variable-width ink driven by stylus *pressure* and stroke
  *velocity*, coalesced pointer events for smooth strokes, palm rejection
  (touch-draw is off by default, two-finger gestures always work). The live overlay paints the
  geometry the stroke will be committed with — same decimation, same smoothing, same chisel
  response, minus the end taper that a finished stroke has and an in-progress one cannot — so
  there is no predicted tail to advance and retract, and the ink reaches the sample the pen has
  just reported instead of trailing samples behind the nib. The first dot lands
  on the press itself. The overlay is a plain synchronised
  canvas on purpose: the browser's low-latency (`desynchronized`) path can present it as an
  opaque black frame when it is reallocated, which is exactly what a fingertip taking the page
  over as a pinch does to it mid-stroke. The pen contact that owns the page keeps it until that
  contact lifts, so a palm the digitizer reclassifies as a pen cannot hand the page away. The
  overlay is page-sized, and it clears only the rectangle it painted last time: handing the
  compositor the whole sheet again on every frame is what a tablet cannot afford, and the ink
  under the nib used to arrive in bursts instead of following the pen.
- **Zooming and turning pages** — a zoom is a plain transform over the layers, and the canvas
  under it is *not* re-allocated on every step: a canvas that is thrown away and made again
  (with the whole page repainted onto it) is what makes a tablet stumble, so the layers keep the
  resolution the device gives them and the block mode — the visible part of the page, drawn at
  the display's own resolution — takes over as soon as the reader is close enough for it to
  matter. A page turn paints the new sheet *before* the browser paints, so the page that
  slides in already has its writing on it.
- **Eight pen nibs** (picked from the palette the pen button opens; the choice is remembered, and
  each nib keeps its own colour and width across sessions), and `[` / `]` cycle through them
  without leaving the page:
  - **Ballpoint** — even, crisp line, no taper (the everyday pen).
  - **Fineliner** — fine technical line that keeps its weight however hard you press.
  - **Gel** — smooth saturated ink with a wet edge.
  - **Fountain** — pressure-sensitive body with thin hairline ends.
  - **Calligraphy** — chisel tip: the line swells across the stroke and thins along it.
  - **Marker** — broad felt tip with a soft, even edge.
  - **Brush** — wide, soft, strongly velocity-sensitive, tapered ends.
  - **Pencil** — translucent graphite with a grainy texture.
- **Pen palette** — the pen button opens the **palette**: the pens with their names and a
  sample of the ink each one lays down, so the nib can be changed without hunting along a row.
  There is one pen icon in the tool row, not a shelf of eight: the row of chips took the room
  the paper needs, and the palette says the same thing in the place the hand goes for it.
  Picking a pen hands the reader that nib *and* the pen itself.
- **Laser pointer** (`L`) — light on the page for pointing things out, never ink. The trail is a
  bright, crisp line with a white-hot leading edge and a glowing spot at the tip; **it does not
  fade while you are drawing with it** — the whole trail stays lit until you lift, and then
  fades away together over the seconds you pick (0.5–6 s). A bright **tail** marks the last
  stretch behind the tip at the length and thickness you set (0.1–2 s, 2–28 units), it comes in
  five colours, and the settings are remembered. Nothing it draws is committed: no stroke,
  nothing to undo, nothing that outlives the page.
- **Ink quality** — samples are decimated and low-pass filtered (position *and*
  width) before rasterising, and each stroke is drawn as a single seamless outline
  with round caps, so handwriting has no light seams or speckles inside a stroke. The
  in-progress overlay and the committed ink render through the same page transform, so ink
  sits under the nib at any zoom and pixel density, and finishing a stroke appends it to the
  page instead of re-rasterising every stroke already there (writing stays instant on
  ink-heavy pages). Zoomed past what the page-sized raster holds — a tablet pinch past about
  1.5× — the layers stop stretching it: they render the *block* of the page the reader is
  looking at at the display's own resolution (ink, ruled paper and PDF alike), a little
  ahead of the view and re-cut as it is panned, so a stroke stays as sharp at 400% as it is
  at fit.
- **Gestures** (toggleable, GoodNotes-style, all in-app implemented):
  - **Scribble to erase** — scrawl over a stroke to delete it.
  - **Circle to select** — draw a closed loop around strokes to lasso them.
  - **Draw & hold to snap** — hold still while drawing to snap to a straight line or
    a closed shape. A loop is read by its corners: three corners are a **triangle** (keeping
    the corners it was drawn with), four a **rectangle**, anything that turns evenly all the
    way round an **ellipse** — so a drawn triangle stays a triangle instead of being squared
    off into a box.
  - **Two-finger tap to undo** — and a three-finger tap redoes, for a tablet with no
    keyboard. Only a still tap counts: a travelling gesture (pinch, swipe) or fingers
    resting while the stylus writes never undoes anything.
- **Stylus extras** — the pen's side button erases for as long as it is held (and pressing it
  while the nib hovers swaps the eraser in and out), a hovering nib shows a ring where it will
  land, and a screen wake lock keeps the display on while a notebook is open.
- **Page navigation** — wheel or trackpad scroll moves through a PDF like a document
  reader: the page pans while there is more of it to see, and a further scroll at the edge
  turns the page (a new page opens at the edge you were heading towards, with a short slide
  animation). On a tablet, two fingers do the same by swiping up or down, and a pinch zooms;
  with finger drawing on, a single finger does it too — a contact flung fast and straight up
  or down is read as a page slide rather than a stroke, and the mark it had begun is dropped.
  The `‹` `›` buttons, arrow keys and PageUp/PageDown share the same page-turn path.
- **PDF workspace** — an imported document keeps its own structure: a **Contents** popover
  lists the PDF's bookmark tree (indented, clickable) and jumps to the page each bookmark
  points at; the page rail takes a page number to jump to; a page can be moved up or down the
  rail, **turned a quarter** — a sideways scan comes upright without leaving the rail, along
  with the ink already written on it, and a turn is one undo — or duplicated with its ink (all
  undoable); and the pages either side of the reader are
  rasterised ahead of time, so turning the page shows a finished page instead of waiting for
  the renderer (each document's rasters are keyed by the file's own fingerprint, so two PDFs
  of the same page size can never show each other's pages).
- **Tools** — pen (eight nibs), highlighter (multiply blend), eraser, select
  (lasso + move + duplicate + delete), **shape** and **text**.
- **Eraser, two ways** (`E`) — **Whole stroke** is the classic rubber: whatever the swipe
  touches leaves the page in one piece, however little of it the eraser crossed. **Partial** is
  the pixel eraser: the swipe cuts the strokes it crosses where it crossed them and the pieces
  stay, keeping the stroke's own colour, width and nib, with the rest of the line untouched. The
  cut shows while the eraser is still down, the page itself is not written to until the pointer
  lifts, and the whole swipe is then a **single undo** — a tap with no travel cuts too, taking a
  round bite where the nib landed. Text boxes and shapes are objects rather than lines of ink, so
  the partial eraser takes them whole instead of slicing a letter or a corner off a rectangle; a
  **Highlighter only** switch on the eraser takes highlighter away and leaves ink alone in either
  mode; and the size slider (8–40 page units) sets the rubber's reach. The shape and the switch
  are remembered.
- **Ruler & protractor** (`R`) — a straight edge laid *on* the page, not a tool: the pen stays in
  hand and writes along it. A **15 cm rule** (a mark every millimetre, the centimetres numbered,
  or inches and sixteenths with one switch) and a **12 cm protractor** sit in the ruler's own
  options. One knob at the origin carries the edge and the other at the far end turns it about
  that origin, snapping to whole degrees with a 15° magnet. A stroke that begins on the drawing
  edge — the rule's long top side, the protractor's baseline — is **locked** to it: every sample
  is pulled back onto that line, so the page gets one dead-straight stroke however the hand
  wanders, while a stroke begun a hair off the plastic is left exactly as written. The edge is
  drawn to the page's own scale, its knobs stay on the sheet, and its placement is remembered —
  though it is never restored in hand: a reload starts with it off the page, one `R` away. While
  a locked stroke is drawn a small readout follows the nib with its length and angle (in mm or
  inches); it lives on the live layer and is gone the moment the hand lifts. The edge is out of
  the way while the laser pointer is in hand — a presentation is not framed by a plastic rule.
- **Pictures on the page** — a picture comes in from the reader's own files or the camera (the
  button beside the exports opens both), from a paste — copy a screenshot, press `Ctrl+V` — or
  from a file dropped on the page — and it lands centred on the sheet, fitted to it and never
  blown up past its own pixels. A picture is
  an object of the page rather than a tool — it is **selected the moment it lands**, so the grips
  are right there: drag it, resize it from a corner, turn it with the stem (the same 15° magnet the ink
  gets), and it copies, exports and undoes exactly as the ink around it does. No lasso is
  needed to pick a picture up: it comes selected, with the tool in hand and the grips drawn.
  The bitmaps live in
  their own store beside the pages, not inside them, so a page record stays small, a backup
  carries the pictures with it, and duplicating a notebook takes copies of them; the whole-stroke
  rubber and the partial eraser both take a picture away in one piece, and until one is decoded its
  frame is drawn rather than a hole left in the page.
- **Shapes** — line, arrow, rectangle, ellipse and triangle, drawn in the current ink colour
  with a weight of their own. Corners are exact: a rectangle is four points and a triangle
  three, and the renderer miters them instead of smoothing, so the sides are straight and the
  angles square. A shape is still an ordinary stroke: it selects, moves, resizes, rotates,
  copies, erases, exports and undoes like anything else drawn by hand — and a hand-drawn loop
  snapped with draw & hold lands as the same kind of shape. A drag too short to be meant
  (under 12 page units) is dropped rather than leaving a dot.
- **Typed text** — the Text tool (`T`) puts a box on the page: tap and type, with three faces
  (sans, serif, mono), three sizes (15, 20 and 28 page units) and the current ink colour,
  chosen in the toolbar and
  remembered. The box wraps as you type, a double-click on it reopens it (with a pen too, not
  just a mouse), the caret and the selection behave the way a text field should, and the box
  is a stroke underneath — it selects, moves, scales (the type grows with it), rotates,
  copies and exports with the rest of the page. `Esc` closes the box and keeps what was typed.
- **Selection transforms** — the Select tool picks ink up with a **lasso**: the loop the hand
  traces is the shape of the selection, so anything it passes over — a word, a picture, a
  scatter of strokes — comes with it, in whatever shape the reader drew it. A selection then
  carries grips: drag a corner to resize the ink
  (pivoting on the opposite corner, nib width scaling with it) or the stem above the box to
  rotate it (snapping to 15° steps near one). Cut, copy and paste move ink between pages —
  `Ctrl+C` `Ctrl+X` `Ctrl+V` or the buttons — and paste drops a copy beside the original when
  the page is the same. Each of them is a single undo. Moving a selection is drawn from the
  small copies of its pictures while the hand is down, so a photograph follows the grip
  instead of the size of the file behind it.
- **Export** — the notebook as one PDF that is *drawn*, not photographed: the ink is written
  out as vector paths, the typed words as real text a reader can select and search, and the
  paper as rules and fills, by a small writer of our own (`src/pdf-write.ts` and
  `src/pdf-canvas.ts`), so the file stays sharp at any zoom, a page of ink weighs a few
  kilobytes instead of a picture of a page, and no PDF library is needed. The one drawing the
  page shares with the screen is the drawing itself — the paper, the rules and the words are
  laid out by the same code on the canvas and in the file, so the two cannot drift apart.
  What cannot be drawn travels as an image: a document's own page, and the photographs on the
  page (a JPEG is carried as it is, without being re-encoded, and a picture with transparency
  brings its mask with it). The current page still exports as PNG.
- **Print & share** — the button beside the exports opens both doors to the same paintings:
  **print** the page or the whole notebook through the browser's print dialog (one sheet a
  page, the notebook's title on the job, none of the app's furniture on the paper), or **share**
  it with the device — the page as PNG or the notebook as PDF, straight to the share sheet when
  there is one (a phone, a tablet), and into Downloads with a word about it when there is not.
- **Backup / restore** — the whole library as a single ZIP (`library.json` plus the source PDF
  of every annotated notebook), written with a store-only ZIP writer and read back by the
  Restore button. Restoring remaps ids, so a backup can be restored next to the notebooks it
  came from without overwriting them; a notebook whose PDF is missing from the ZIP still
  comes back, blank-paged. The library nudges when it has not been backed up for two weeks.
- **Honest saving** — every write goes through one path that names what it is doing ("saving
  page 3 of Physics"), so a write that fails — a full device, or a second tab holding an old
  database — raises one copyable banner instead of a note that only looks saved. The toolbar
  carries a save dot (amber while writing, red with a **Retry** when a failure is being
  retried with backoff), and a render error shows a recover screen instead of a blank page.
- **Storage panel** — the Storage button breaks this device's storage down by notebook
  (PDF data, pictures vs ink), offers to ask the browser to keep the data, and can drop a stored
  PDF copy while keeping the notebook, its pages and every stroke.
- **Reading** — a **Text** tool (`T`) lays the PDF's own words invisibly over the page image,
  so a drag (or a stylus drag) selects them and `Ctrl+C` copies them, while a *tap* instead
  starts a typed text box of your own; **night mode** (`N`) inverts the page to dark
  paper with light ink, and **Follow the system** keeps it in step with the device the notebook
  is read on — live while the app is open, and taking the device's answer again on the next
  open — until a night choice of your own (the switch or `N`) takes the page back into your
  hands; a **two-page spread** shows and turns the pair (1,2) (3,4) with the rail
  marking both halves; and **left-handed mode** mirrors the rail and both toolbar rows. The four
  switches live in the Reading popover and are remembered.
- **Editing** — undo/redo (operation stack), autosave to IndexedDB, no server.
- **Fills the screen** — opening a notebook or finishing a PDF import lays the page across the
  whole window: the paper takes the window's full width with no dead space around it, and it
  carries on past the bottom of the screen, so you read down the page the way a document reader
  scrolls. **Fit to screen** puts the whole page on screen instead — under the top bar, down to
  the floating tool pill (with the page's edges never under it or off-screen), centred — and
  **Fill screen** takes the window back; both sit beside the zoom controls. Rotating a tablet
  refits it, and a resize that happens while a field has the focus (the on-screen keyboard, say)
  is ignored until you leave it — so the page never rescales mid-rename.
- **Focus mode** (`F`) — the page alone on the screen: both toolbar rows and the rail step
  aside (the page nav stays in reach) and the ink flows as it always does; `F` or `Esc` brings
  the furniture back, and while they are gone a small button floats over the page for a finger
  with no keyboard at hand.
- **Installable and offline** — the production build registers a service worker, so the app opens
  from the home screen with no network and picks up a new deploy on the next visit. Installed, it
  can **open a PDF straight off the device** (`Open with InkNote`: the file arrives through the
  File Handling API and is imported like any other) and the app shortcuts start a **new
  notebook**, an **import**, or land in the **library**. Cloudflare Pages serves the build with a
  strict `Content-Security-Policy` (nothing loads from anywhere but this origin, which is where
  everything already comes from) plus `nosniff`, a referrer policy and a permissions policy.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `P` / `H` / `E` / `S` / `V` / `A` / `T` / `L` | pen, highlighter, eraser, select (`S` or `V`), shape, text, laser pointer |
| `1` – `7` | pen, highlighter, eraser, select, shape, text, laser |
| `[` / `]` | previous / next nib (pen tool) |
| `R` | lay the ruler / protractor on the page, or take it up |
| `N` | night mode |
| `F` | focus mode — the page alone on the screen (`Esc` leaves it) |
| `Ctrl/Cmd + Z` / `Ctrl/Cmd + Shift + Z` | undo / redo |
| `Delete` / `Backspace` | delete selected strokes |
| `Ctrl/Cmd + D` | duplicate selection |
| `Ctrl/Cmd + C` / `X` / `V` | copy / cut / paste the selection (paste works across pages) |
| `Ctrl/Cmd + K` or `/` | focus the library search (in the library) |
| double-click (or `T` then tap) | edit a text box |
| `Esc` | deselect / cancel (closes a text box, keeping what was typed; leaves focus mode) |
| `+` / `-` | zoom in / out |
| arrow keys | previous / next page |
| `Space` + drag | pan |
| `Ctrl/Cmd` + wheel | zoom at cursor |

## Input behaviour

- **Pen** — pressure and velocity drive stroke width through the nib in hand (a fineliner
  ignores both; a fountain nib lives on pressure; a brush on speed; the calligraphy nib reads
  *direction*), pointer events are coalesced for
  smooth strokes, and the samples are smoothed before drawing (see *Ink quality* above).
- **Finger** — does *not* draw until the reader says so. A finger on a tablet is usually the
  hand resting on the page, not a request for ink, so the hand button in the top bar is the
  switch: tapped on, a finger draws like a pen; tapped off, a finger never leaves ink and only
  pans, pinches and turns pages. It starts off on every opening, so a reader who wants to
  write with a finger says so with the button. Two-finger navigation keeps working either way.
- **Two fingers** — pinch to zoom, swipe up/down to scroll (and turn pages when the page
  fits), swipe sideways to pan. The gesture's job is decided once and then kept for its
  whole lifetime (~20 px of travel), and a zoom is anchored to the point that was under the
  fingers when the pinch *started*, so the page stays still instead of drifting with the
  hand. Finger moves are measured one round at a time — every fingertip that is moving has
  reported — because a per-event sample pairs a fresh fingertip with a stale one and makes a
  plain swipe look like a pinch.
- **Palm rejection** — a pen-down always wins: while the stylus is on the page, a single
  touch contact (palm heel, knuckle, fingertip) is only tracked — it cannot feed points into
  the stroke, end it early, or start a pinch. Two fingertips that *move* on purpose are the
  one exception: they take the page over as a pinch or a swipe, and the stroke in progress is
  abandoned rather than committed. Outside a stroke, contacts wider than the palm threshold
  are ignored even when finger drawing is on; the threshold starts at 48 CSS px and grows to
  twice the narrowest contact seen (capped at 110 px), so panels that report fat fingertips
  stay usable.
- **Laser** — with the laser in hand the pen (or a finger, when finger drawing is on) leaves
  light instead of ink: the trail follows the contact, glows, and fades behind it. Two fingers
  still pinch and pan as usual, and the contact that starts a trail owns it in the same way a
  stroke's does.
- **Mouse** — draws like a finger, so the app is fully usable without a tablet.
## Running it

```bash
npm install
npm run dev            # the app on :5173, no network, no server
npm run build          # tsc --noEmit, then the production build into dist/
npm run preview        # serve that build

npm run test:e2e       # the whole browser check suite (see tests/README.md)
```

The app is a static build with an empty backend: everything (notebooks, ink, imported PDFs)
lives in this browser's IndexedDB, and Cloudflare Pages can serve `dist/` as it comes — the
service worker, the manifest with its file handlers, and `public/_headers` travel with it.
