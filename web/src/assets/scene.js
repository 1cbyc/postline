// The home page's one moving scene, tied to the scroll position: the words in
// the Markdown file travel into the card postline renders from them, and the
// card then takes its slot in the week. Without this file, or with reduced
// motion, the page shows the same file and card side by side.

const exhibit = document.querySelector(".exhibit");
const grid = exhibit?.querySelector(".exhibit-grid");
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
const wide = window.matchMedia("(min-width: 901px) and (min-height: 600px)");

// Where each piece sits on the rendered card, in its own 1200 x 1200 pixels: x, y, width, height.
const PIECES = [
  ["AI security", [86, 257, 184, 26]],
  ["LLM output is untrusted input,", [86, 311, 946, 75]],
  ["not your application's output.", [86, 386, 928, 75]],
  ["Rendered as HTML", [218, 535, 309, 34], 0],
  ["Cross-site scripting through the model", [217, 583, 440, 31], 0],
  ["xss", [998, 548, 83, 50], 0],
  ["Executed as a query", [218, 698, 330, 41], 1],
  ["Injection, with a model in the middle", [217, 746, 410, 31], 1],
  ["injection", [942, 711, 139, 50], 1],
  ["Fetched as a URL", [218, 861, 280, 34], 2],
  ["Server-side request forgery", [217, 908, 319, 33], 2],
  ["ssrf", [992, 874, 89, 50], 2],
  ["Validate what comes out, not just what goes in.", [85, 1098, 538, 32]],
];
const ROWS = [
  [86, 499, 1028, 147],
  [86, 662, 1028, 147],
  [86, 825, 1028, 148],
];
const CARD = 1200;
const SVG = "http://www.w3.org/2000/svg";

const clamp = (n) => Math.min(1, Math.max(0, n));
const span = (p, from, to) => clamp((p - from) / (to - from));
const mix = (a, b, t) => a + (b - a) * t;
const inOut = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
const out = (t) => 1 - (1 - t) ** 3;

function make(className, parent, text) {
  const element = document.createElement("div");
  element.className = className;
  if (text !== undefined) element.textContent = text;
  parent.append(element);
  return element;
}

/** Wraps each piece of text in the file, in reading order, so it can be measured and dimmed. */
function wrapSources(code, texts) {
  const spans = [];
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  let from = 0;
  for (const text of texts) {
    let at = -1;
    while (node && (at = node.data.indexOf(text, from)) < 0) {
      node = walker.nextNode();
      from = 0;
    }
    if (!node) return undefined;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + text.length);
    const wrapper = document.createElement("span");
    wrapper.className = "t-source";
    range.surroundContents(wrapper);
    walker.currentNode = wrapper.lastChild;
    node = walker.nextNode();
    from = 0;
    spans.push(wrapper);
  }
  return spans;
}

function buildWeek(parent) {
  const week = make("scene-week", parent);
  const days = ["Mon 2", "Tue 3", "Wed 4", "Thu 5", "Fri 6"].map((name) => {
    const day = make("scene-day", week);
    make("scene-rule", day);
    make("scene-name", day, name);
    return day;
  });
  const slot = (day) => {
    const element = make("scene-slot", day);
    const card = make("scene-card", element);
    const meta = make("scene-meta", element);
    const time = make("scene-time", meta, "8:30 AM");
    const state = make("scene-state", meta);
    make("scene-queued", state, "linkedin queued");
    const published = make("scene-published", state, "linkedin published");
    const tick = document.createElementNS(SVG, "svg");
    tick.setAttribute("viewBox", "0 0 16 16");
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", "M3 8.5l3.2 3.2L13 5");
    path.setAttribute("pathLength", "1");
    tick.append(path);
    published.prepend(tick);
    return { element, card, meta, time, state };
  };
  const tuesday = slot(days[1]);
  const thursday = slot(days[3]);
  const next = new Image(760, 760);
  next.src = "/least-privilege.png";
  next.alt = "";
  thursday.card.append(next);
  return { week, days, tuesday, thursday };
}

function createScene() {
  const file = grid.querySelector(".file");
  const code = file.querySelector("code");
  const arrow = grid.querySelector(".arrow");
  const shot = grid.querySelector(".card-shot");
  const image = shot.querySelector("img");
  const caption = shot.querySelector("figcaption");
  const sources = wrapSources(code, ["2026-11-03 08:30", ...PIECES.map(([text]) => text)]);
  if (!sources) return undefined;

  const layer = make("scene-layer", grid);
  layer.setAttribute("aria-hidden", "true");
  // The week sits behind the file and the card, and everything in flight sits in front.
  const backdrop = make("scene-layer is-behind", grid);
  backdrop.setAttribute("aria-hidden", "true");
  const week = buildWeek(backdrop);

  // Covers hide the finished text on the real card until its words arrive.
  const mask = make("scene-mask", layer);
  const cover = (box, className) => {
    const element = make(`scene-cover ${className}`, mask);
    const [x, y, w, h] = box.map((n) => `${(n / CARD) * 100}%`);
    Object.assign(element.style, { left: x, top: y, width: w, height: h });
    return element;
  };
  const pieceCovers = PIECES.map(([, box, row]) => cover(box, row === undefined ? "" : "on-panel"));
  const rowCovers = ROWS.map((box) => cover(box, ""));

  const flights = PIECES.map(([text, box], index) => {
    const element = make("scene-piece", layer);
    const words = make("scene-words", element, text);
    const drawn = make("scene-drawn", element);
    return { element, words, drawn, box, source: sources[index + 1] };
  });
  const clock = make("scene-words scene-clock", layer, "2026-11-03 08:30");

  let pinned = false;
  let size = {};

  function measure() {
    pinned = wide.matches;
    exhibit.classList.toggle("is-pinned", pinned);
    for (const element of [file, image, mask]) element.style.transform = "";
    const origin = grid.getBoundingClientRect();
    const rect = (element) => {
      const box = element.getBoundingClientRect();
      return { x: box.left - origin.left, y: box.top - origin.top, w: box.width, h: box.height };
    };
    size = {
      card: rect(image),
      file: rect(file),
      bar: rect(file.querySelector("figcaption")),
      at: rect(sources[0]),
      slot: rect(week.tuesday.card),
      time: rect(week.tuesday.time),
    };
    const font = getComputedStyle(code).fontSize;
    const scale = size.card.w / CARD;
    Object.assign(mask.style, { left: `${size.card.x}px`, top: `${size.card.y}px`, width: `${size.card.w}px`, height: `${size.card.h}px` });
    clock.style.fontSize = font;
    for (const flight of flights) {
      const [x, y, w, h] = flight.box;
      flight.from = rect(flight.source);
      flight.to = { x: size.card.x + x * scale, y: size.card.y + y * scale, w: w * scale, h: h * scale };
      flight.words.style.fontSize = font;
      Object.assign(flight.drawn.style, {
        width: `${flight.to.w}px`,
        height: `${flight.to.h}px`,
        backgroundSize: `${size.card.w}px ${size.card.h}px`,
        backgroundPosition: `${-x * scale}px ${-y * scale}px`,
      });
    }
  }

  function target() {
    if (pinned) {
      const box = exhibit.getBoundingClientRect();
      return clamp(-box.top / (box.height - window.innerHeight));
    }
    // On small screens nothing is pinned: the card fills in while it scrolls into view.
    const top = shot.getBoundingClientRect().top;
    return clamp((window.innerHeight * 0.92 - top) / (window.innerHeight * 0.72));
  }

  function draw(progress) {
    const assembly = pinned ? span(progress, 0.03, 0.56) : progress;
    const landed = flights.map((flight, index) => {
      const start = (index / (flights.length - 1)) * 0.66;
      const t = span(assembly, start, start + 0.34);
      const e = inOut(t);
      const { from, to } = flight;
      const x = mix(from.x, to.x, e);
      const y = mix(from.y, to.y, e) - Math.sin(Math.PI * e) * (pinned ? 26 : 0);
      const w = mix(from.w, to.w, e);
      const h = mix(from.h, to.h, e);
      const moving = t > 0 && t < 1;
      flight.element.style.visibility = moving ? "visible" : "hidden";
      if (moving) {
        const turn = span(t, 0.38, 0.62);
        flight.element.style.transform = `translate(${x}px, ${y}px)`;
        flight.words.style.transform = `scale(${w / from.w}, ${h / from.h})`;
        flight.words.style.opacity = 1 - turn;
        flight.drawn.style.transform = `scale(${w / to.w}, ${h / to.h})`;
        flight.drawn.style.opacity = turn;
      }
      flight.source.style.opacity = t > 0 ? 0.28 : 1;
      pieceCovers[index].style.visibility = t < 1 ? "visible" : "hidden";
      return t;
    });
    rowCovers.forEach((element, row) => {
      const title = landed[3 + row * 3];
      element.style.clipPath = `inset(0 0 0 ${out(span(title, 0.3, 0.95)) * 100}%)`;
    });
    // The rest of the file steps back while its words are on the move.
    const quiet = Math.min(span(assembly, 0, 0.12), 1 - span(assembly, 0.88, 1));
    code.style.opacity = 1 - quiet * (pinned ? 0.35 : 0.6);
    if (!pinned) {
      backdrop.classList.remove("has-week");
      clock.style.visibility = "hidden";
      sources[0].style.opacity = 1;
      for (const element of [file, arrow, caption]) Object.assign(element.style, { opacity: "", clipPath: "" });
      return;
    }

    // The week draws itself, the card shrinks into Tuesday and the file folds down to its name.
    backdrop.classList.toggle("has-week", progress > 0.58);
    const move = inOut(span(progress, 0.62, 0.84));
    const { card, slot, file: page, bar, at, time } = size;
    const cardMove = `translate(${(slot.x - card.x) * move}px, ${(slot.y - card.y) * move}px) scale(${mix(1, slot.w / card.w, move)})`;
    image.style.transform = cardMove;
    mask.style.transform = cardMove;

    const fold = inOut(span(progress, 0.59, 0.72));
    const drop = inOut(span(progress, 0.66, 0.86));
    const label = Math.min(1, slot.w / 330);
    file.style.clipPath = progress > 0.59 ? `inset(0 ${mix(0, page.w - Math.min(page.w, 330), drop)}px ${(page.h - bar.h - 1) * fold}px 0 round 14px)` : "";
    file.style.transform = `translate(${(slot.x - page.x) * drop}px, ${(slot.y + slot.h + 12 - page.y) * drop}px) scale(${mix(1, label, drop)})`;
    arrow.style.opacity = 1 - span(progress, 0.57, 0.62);
    caption.style.opacity = 1 - span(progress, 0.57, 0.62);

    week.days.forEach((day, index) => {
      const t = out(span(progress, 0.58 + index * 0.025, 0.74 + index * 0.025));
      day.style.setProperty("--draw", t);
    });
    const thursday = out(span(progress, 0.76, 0.93));
    week.thursday.element.style.transform = `translateY(${(1 - thursday) * 100}vh)`;

    // The time in the file becomes the time in the slot.
    const tick = inOut(span(progress, 0.6, 0.86));
    const flying = tick > 0 && tick < 1;
    clock.style.visibility = flying ? "visible" : "hidden";
    clock.style.transform = `translate(${mix(at.x, time.x, tick)}px, ${mix(at.y, time.y, tick)}px)`;
    sources[0].style.opacity = tick > 0 ? 0.28 : 1;
    week.tuesday.time.style.visibility = tick >= 1 ? "visible" : "hidden";
    week.tuesday.state.style.clipPath = `inset(0 ${(1 - out(span(progress, 0.84, 0.9))) * 100}% 0 -4rem)`;
    week.tuesday.element.style.setProperty("--sent", inOut(span(progress, 0.91, 0.98)));
  }

  let shown = -1;
  let frame = 0;
  let last = 0;
  function tickFrame(now) {
    frame = 0;
    const goal = target();
    const step = 1 - Math.exp(-Math.min(64, now - last) / 70);
    last = now;
    shown = Math.abs(goal - shown) < 0.0004 || shown < 0 ? goal : mix(shown, goal, step);
    draw(shown);
    if (shown !== goal) request();
  }
  function request() {
    if (!frame) {
      if (performance.now() - last > 100) last = performance.now() - 16;
      frame = requestAnimationFrame(tickFrame);
    }
  }
  function refresh() {
    measure();
    shown = target();
    draw(shown);
  }

  exhibit.classList.add("is-scene");
  refresh();
  document.fonts.ready.then(refresh);
  window.addEventListener("scroll", request, { passive: true });
  window.addEventListener("resize", refresh);
  // Firefox and Safari update the query after the resize event, so one jump (turning a tablet) needs this too.
  wide.addEventListener("change", refresh);

  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("scroll", request);
    window.removeEventListener("resize", refresh);
    wide.removeEventListener("change", refresh);
    exhibit.classList.remove("is-scene", "is-pinned");
    layer.remove();
    backdrop.remove();
    for (const source of sources) source.replaceWith(...source.childNodes);
    code.normalize();
    for (const element of [file, code, image, arrow, caption]) element.removeAttribute("style");
  };
}

if (grid) {
  let stop;
  const update = () => {
    stop?.();
    stop = reduced.matches ? undefined : createScene();
  };
  update();
  reduced.addEventListener("change", update);
  window.addEventListener("beforeprint", () => {
    stop?.();
    stop = undefined;
  });
  window.addEventListener("afterprint", update);
}
