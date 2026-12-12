import "./styles/base.css";
import { mark, markWhen } from "./trace";

import type { EditorView } from "prosemirror-view";
import { TextSelection } from "prosemirror-state";
import { render } from "solid-js/web";
import { App } from "./chrome/App";
import { basename, dirname } from "./chrome/library";
import { countDoc, librarySortOf, outlineOf, setUi, ui } from "./chrome/store";
import { dropFiles, imageExtension, insertImages } from "./editor/clipboard";
import { insertTable } from "./editor/commands";
import { directionStore, loadDirections, setBaseDirection, storeDirections, storedDirections } from "./editor/direction";
import { createEditor, redraw, runCommand } from "./editor/editor";
import { setWhitespace } from "./editor/whitespace";
import { trackContextMenu } from "./editor/contextmenu";
import { setClipboardWriter } from "./editor/editing";
import { linkAt, openLink } from "./editor/links";
import { imageAt, imageNode, removeImage, setImageSrc, setImageZoom, switchImageSyntax, withSrc } from "./editor/imagetools";
import { frontMatterValue, rootedSrc, setFrontMatterValue } from "./editor/frontmatter";
import { setReadonly } from "./editor/readonly";
import { DocSync } from "./editor/sync";
import { remoteHighlight } from "./editor/remotehighlight";
import { aiTarget, PRESETS } from "./editor/ai";
import { isDeck, setMarpThemeSource, slideAt, slideStart } from "./marp/marp";
import { deckPage } from "./marp/export";
import { connect, inTauri, report, type Settings } from "./ipc";
import { Search, editorTarget, sourceTarget } from "./chrome/search";
import { blockOfLine, SourceMode } from "./chrome/source";
import { fileSearchOptionsOf, onFileSearchHidden, restoreFileSearch, toggleFileSearch } from "./chrome/librarySearch";
import { buildPattern } from "./chrome/search";
import { setSearch } from "./editor/search";
import { mirrorTheme, preferRtlFont, setRtlFont } from "./chrome/rtlstyle";
import { applyTheme, themeCss } from "./chrome/theme";
import { exportHtml, relative } from "./export";
import { refreshDiagrams } from "./editor/diagramview";
import { clearMathCache, hasMath, mathIdle, mathJaxSettled, setMathOptions } from "./math";
import { initMarkdown, parseMarkdown, setFlavor } from "./md";

async function main() {
  // No transitions while the window opens with the sidebar already shown.
  document.body.classList.add("typora-node", "native-window", "html-for-mac", "no-collapse-outline", "allow-file-tree-scroll", "no-animation");
  setTimeout(() => document.body.classList.remove("no-animation"), 500);

  // The parser compiles while the settings and the document arrive.
  const parserReady = initMarkdown();
  // Awaited below; failures surface there, not as unhandled rejections first.
  parserReady.catch(() => {});
  const backend = await connect();
  const [initialSettings, opened] = await Promise.all([backend.settings(), backend.initialDocument()]);
  mark("document");
  let settings = initialSettings;
  setFlavor(settings.flavor);
  setMathOptions({ autoNumber: settings.autoNumberMath });
  /** The editor's element, once it is mounted (right-to-left styles are measured in it). */
  let write: HTMLElement | null = null;
  setRtlFont(settings.persianFont, settings.persianFontScale);
  const showTheme = async (id: string) => {
    setUi("theme", await applyTheme(backend, id));
    preferRtlFont();
    if (write) {
      mirrorTheme(write);
      setBaseDirection(view, baseDirection(write));
    }
    refreshDiagrams();
  };
  // The document parses while the theme's style sheet loads.
  const themeShown = showTheme(settings.theme).then(() => mark("theme"));
  themeShown.catch(() => {});
  setUi("librarySort", librarySortOf(settings));
  setUi("fileSearch", "options", fileSearchOptionsOf(settings));
  // Typora's classes: `hide-footer` takes the status bar away and lets the page fill its room.
  const showStatusBar = (shown: boolean) => {
    document.body.classList.toggle("show-footer", shown);
    document.body.classList.toggle("hide-footer", !shown);
  };
  showStatusBar(settings.showStatusBar);
  backend.onSettings((s) => {
    showStatusBar(s.showStatusBar);
    if (s.showHiddenFiles !== settings.showHiddenFiles) setUi("libraryVersion", (v) => v + 1);
    setUi("librarySort", librarySortOf(s));
    setUi("fileSearch", "options", fileSearchOptionsOf(s));
    if (s.persianFont !== settings.persianFont || s.persianFontScale !== settings.persianFontScale)
      setRtlFont(s.persianFont, s.persianFontScale);
    settings = s;
    if (view) showWhitespace(s);
    if (s.theme !== ui.theme) void showTheme(s.theme);
  });
  await parserReady;
  mark("wasm");
  const { doc } = parseMarkdown(opened.text);
  mark("parsed");
  await themeShown;
  // MathJax takes a while to load and start: begin while the editor is built (not
  // sooner: its download held up the theme's style sheet).
  if (hasMath(opened.text, settings.flavor.inlineMath)) void mathJaxSettled();
  setUi("path", opened.path);
  backend.onPathChanged((path) => {
    setUi("path", path);
    // Directions set by hand go with the file to its new name.
    if (view) storeDirections(path, view.state);
  });

  const sync = new DocSync(backend, opened.id, doc, opened.version);
  let view!: EditorView;
  let imageRoot = frontMatterValue(doc, "typora-root-url");
  let sourceHost!: HTMLElement;
  const source = new SourceMode(backend, opened.id, sync, () => view, () => sourceHost);
  setMarpThemeSource(() => backend.marpThemes());
  const search = new Search(() =>
    source.active && source.codeMirror ? sourceTarget(source.codeMirror, () => search.refresh()) : editorTarget(view),
  );
  const toggleSource = async () => {
    setUi("sourceMode", await source.toggle());
    search.retarget();
  };
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;

  /** The document the outline, deck flag and `docSeq` were last updated for. */
  let refreshedDoc: typeof doc | null = null;
  const refresh = () => {
    refreshTimer = null;
    const current = view.state.doc;
    const { from, to, empty } = view.state.selection;
    const selected = empty ? "" : current.textBetween(from, to, "\n", " ");
    setUi("counts", countDoc(current, selected));
    // A moved cursor changes only the counts: the outline and the slides (a full
    // render of the deck) wait for the document to change.
    if (current === refreshedDoc) return;
    refreshedDoc = current;
    setUi("outline", outlineOf(current));
    setUi("deck", isDeck(current));
    setUi("docSeq", (n) => n + 1);
  };

  setClipboardWriter((text, html) => backend.writeClipboard(text, html));
  trackContextMenu(
    () => view,
    () => !source.active,
    (cx) => void backend.setContextMenu(cx).catch(report),
  );
  // Edit › Whitespace and Line Breaks.
  const showWhitespace = (s: Settings) => {
    document.body.classList.toggle("hide-br-and-line-break", s.hideBr);
    document.body.classList.toggle("ignore-line-break", s.ignoreLineBreak);
    setWhitespace(view, { indentFirstLine: s.indentFirstLine, ignoreLineBreak: s.ignoreLineBreak });
  };
  /** Tell agents what is selected, when it changes. */
  let selectionTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSelection = "null";
  const reportSelection = (v: EditorView) => {
    const { from, to, empty } = v.state.selection;
    const doc = v.state.doc;
    const startBlock = doc.resolve(from).index(0);
    const $to = doc.resolve(to);
    // A selection ending at the very start of a block leaves that block out.
    const atStart = $to.depth > 0 && $to.start(1) === to;
    const endBlock = Math.max(startBlock, $to.index(0) - (atStart ? 1 : 0));
    const selection = empty ? null : { text: doc.textBetween(from, to, "\n\n", " "), startBlock, endBlock };
    const json = JSON.stringify(selection);
    if (json === lastSelection) return;
    lastSelection = json;
    void backend.reportSelection(opened.id, selection).catch(() => {});
  };
  const mountEditor = (el: HTMLElement) => {
    view = createEditor(el, {
      doc,
      plugins: [sync.plugin(), remoteHighlight(), aiTarget(), directionStore(() => ui.path)],
      assetUrl: (src) => backend.assetUrl(ui.path, rootedSrc(src, imageRoot)),
      openLink: (href) => backend.openLink(href),
      saveImage: async (image) =>
        backend.saveImage(opened.id, new Uint8Array(await image.arrayBuffer()), imageExtension(image.type) ?? "png"),
      onChange: (v) => {
        // Format › Image › Use Image Root Path: images under `/` move with the root.
        const root = frontMatterValue(v.state.doc, "typora-root-url");
        if (root !== imageRoot) {
          imageRoot = root;
          redraw(v);
        }
        const head = v.state.selection.head;
        setUi("activeHeading", ui.outline.findLastIndex((h) => h.pos <= head));
        if (ui.slidePreview) setUi("slide", slideAt(v.state.doc, head));
        if (!refreshTimer) refreshTimer = setTimeout(refresh, 150);
        search.refresh();
        clearTimeout(selectionTimer);
        selectionTimer = setTimeout(() => reportSelection(v), 250);
      },
    });
    showWhitespace(settings);
    write = view.dom;
    mirrorTheme(write);
    setBaseDirection(view, baseDirection(write));
    loadDirections(view, storedDirections(ui.path));
  };

  /** Edit › Line Endings: convert the document's line endings. */
  const setLineEndings = async (crlf: boolean) => {
    await source.flush();
    await sync.flush();
    const { text } = await backend.documentText(opened.id);
    const lf = text.replace(/\r\n/g, "\n");
    const next = crlf ? lf.replace(/\n/g, "\r\n") : lf;
    if (next === text) return;
    await backend.setText(opened.id, next);
    await sync.resync();
    await source.reload();
  };

  /** Open a file from the sidebar or Quick Open, with this window's edits sent first. */
  const openFile = async (path: string) => {
    if (path === ui.path) return;
    await source.flush();
    await sync.flush();
    // With Auto Save, the document is saved instead of opening the file in a new window.
    if (settings.autoSave && ui.path && (await backend.isDirty(opened.id))) await save(false);
    await backend.openHere(path);
  };

  /** Show the sidebar search's match at zero-based source `line`, as Typora does: the
   * editor highlights the matches and selects the first one from that line's block. */
  const gotoMatch = async (line: number) => {
    const query = ui.fileSearch.query;
    if (!query) return;
    if (source.active && source.codeMirror) {
      source.codeMirror.setCursor(line, 0);
      source.codeMirror.scrollIntoView({ line, ch: 0 }, 100);
      return;
    }
    await sync.flush();
    const { text } = await backend.documentText(opened.id);
    const block = blockOfLine(text, line);
    let pos = 0;
    for (let i = 0; i < block && i < view.state.doc.childCount; i++) pos += view.state.doc.child(i).nodeSize;
    setSearch(view, buildPattern(query, ui.fileSearch.options), pos);
  };
  const GOTO_KEY = "marpora.searchGoto";
  /** Open a sidebar search result; another file reloads the window, so the line waits
   * in the session until it is back. */
  const openMatch = async (path: string, line: number) => {
    if (path === ui.path) return gotoMatch(line);
    sessionStorage.setItem(GOTO_KEY, JSON.stringify({ path, line }));
    await openFile(path);
  };
  onFileSearchHidden(() => {
    if (!ui.search.open && !source.active) setSearch(view, null, view.state.selection.from, false);
  });
  const selectedText = () => {
    const { from, to } = view.state.selection;
    return view.state.doc.textBetween(from, to, "\n");
  };

  // Before the sidebar renders, which saves the search as it is.
  restoreFileSearch(backend);
  render(
    () => (
      <App
        backend={backend}
        onOpenFile={(path) => void openFile(path).catch(report)}
        onOpenMatch={(path, line) => void openMatch(path, line).catch(report)}
        selectedText={selectedText}
        mountEditor={mountEditor}
        onInsertTable={(cols, rows) => {
          insertTable(cols, rows - 1)(view.state, view.dispatch, view);
          view.focus();
        }}
        mountSource={(el) => (sourceHost = el)}
        view={() => view}
        slides={{
          markdown: async () => {
            await sync.flush();
            return (await backend.documentText(opened.id)).text;
          },
          assetUrl: (src) => backend.assetUrl(ui.path, rootedSrc(src, imageRoot)),
          gotoSlide: (index) => {
            const at = slideStart(view.state.doc, index);
            view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(at))).scrollIntoView());
            view.focus();
          },
          setTheme: (name) => !source.active && setFrontMatter("theme", name),
          openThemeFolder: () => void backend.openMarpThemeFolder().catch(report),
        }}
        onOutlineClick={(pos) => {
          const tr = view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos + 1)));
          view.dispatch(tr);
          (view.nodeDOM(pos) as HTMLElement | null)?.scrollIntoView({ block: "start", behavior: "smooth" });
          view.focus();
        }}
        onToggleSource={() => void toggleSource()}
        search={search}
      />
    ),
    document.body,
  );
  refresh();
  // A Marp deck opens with its slides showing.
  if (ui.deck) {
    setUi("slide", slideAt(view.state.doc, view.state.selection.head));
    setUi("slidePreview", true);
  }
  view.focus();
  mark("editable");
  showWindow();
  markWhen("settled", async () => {
    await mathIdle();
    while (document.querySelector(".math-jax-preprocess")) {
      await new Promise((done) => setTimeout(done, 20));
      await mathIdle();
    }
  });
  try {
    const pending = JSON.parse(sessionStorage.getItem(GOTO_KEY) ?? "null");
    sessionStorage.removeItem(GOTO_KEY);
    if (pending && pending.path === ui.path) void gotoMatch(pending.line).catch(report);
  } catch {
    // No match to show.
  }
  // A window opened on a folder starts with its files showing, as in Typora.
  if (!opened.path)
    void backend.libraryInfo().then((info) => {
      if (info.openedFolder) setUi({ sidebar: true, sidebarTab: "files" });
    });

  backend.onRemotePatch((id, patch) => {
    if (id === opened.id) void sync.applyRemote(patch).then(() => source.reload());
  });

  /** Ask before dropping unsaved edits for the file on disk. */
  const reloadFromDisk = async (question: string) => {
    await source.flush();
    await sync.flush();
    if (await backend.isDirty(opened.id)) {
      const reload = await confirmDialog(question, "Reload");
      if (!reload) return;
    }
    await backend.reloadDocument(opened.id);
  };
  /** How the document refers to file `p`: relative to its folder when inside it. */
  const fileSrc = (p: string) => {
    const dir = ui.path ? ui.path.slice(0, ui.path.lastIndexOf("/") + 1) : null;
    return settings.useRelativeImagePath && dir && p.startsWith(dir) ? p.slice(dir.length) : p;
  };
  backend.onFileDrop((paths, x, y) => {
    if (source.active) return;
    dropFiles(view, paths, x, y, fileSrc, (p) => void openFile(p).catch(report));
  });
  /** Format › Image › Insert Local Images…: images picked in a dialog, at the cursor. */
  const insertLocalImages = async () => {
    if (!inTauri || source.active) return;
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      multiple: true,
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "svg"] }],
    });
    const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
    if (paths.length) insertImages(view, paths.map(fileSrc));
    view.focus();
  };
  /** Format › Image's file items, on the image at the cursor. */
  const imageFile = async (id: string) => {
    const at = imageAt(view.state);
    if (!at) return;
    // Readonly Mode: nothing that would change the document (or its image files).
    if (!view.editable && id !== "image-reveal" && id !== "image-copy") return;
    const file = rootedSrc(at.src, imageRoot);
    if (id === "image-copy-to" || id === "image-move-to") {
      const src = await backend.relocateImage(file, id === "image-copy-to");
      // The image now refers to the new file; the document may have changed meanwhile.
      const now = imageAt(view.state);
      if (src !== null && now?.src === at.src) setImageSrc(view, now, src);
      return;
    }
    if (id === "image-delete") {
      if (!(await confirmDialog(`Move “${basename(at.src)}” to the Trash?`, "Move to Trash"))) return;
      await backend.imageFileAction(file, "trash");
      const now = imageAt(view.state);
      if (now?.src === at.src) removeImage(view, now);
      return;
    }
    await backend.imageFileAction(file, id === "image-reveal" ? "reveal" : "copy");
  };
  /** How the document's front matter names folder `dir`: relative to the document's
   * folder, as Typora writes `./assets` or `../`, when it has one. */
  const folderValue = (dir: string) => {
    if (!ui.path) return dir;
    const from = dirname(ui.path);
    if (dir === from) return "./";
    const rel = relative(from, dir);
    return rel.startsWith("..") ? rel : `./${rel}`;
  };
  const setFrontMatter = (key: string, value: string | null) => {
    const tr = setFrontMatterValue(view.state, key, value);
    if (tr) view.dispatch(tr);
  };
  const pickFolder = () => backend.pickFolder(ui.path ? dirname(ui.path) : undefined);
  /** Format › Image › When Insert: where this document's pasted images go. */
  const INSERT_RULES: Record<string, string | null> = {
    global: null,
    folder: "./",
    assets: "./assets",
    "per-file": "./${filename}.assets",
  };
  const imageInsertRule = async (rule: string) => {
    const value = rule === "custom" ? await pickFolder() : INSERT_RULES[rule];
    if (rule === "custom" && value === null) return;
    setFrontMatter("typora-copy-images-to", value === null ? null : rule === "custom" ? folderValue(value) : value);
  };
  /** Format › Image › Copy or Move All Images to…: every local image's file into a
   * folder, the document then referring to the new files. */
  const relocateAllImages = async (keep: boolean) => {
    const dir = await pickFolder();
    if (dir === null) return;
    const srcs = new Set<string>();
    view.state.doc.descendants((node, pos) => {
      const image = imageNode(node, pos);
      if (image?.src && !/^[a-z][a-z0-9+.-]*:/i.test(image.src)) srcs.add(image.src);
    });
    const list = [...srcs];
    const moved = await backend.relocateImages(list.map((s) => rootedSrc(s, imageRoot)), dir, keep);
    const to = new Map(list.flatMap((s, i) => (moved[i] === null ? [] : [[s, moved[i]!]])));
    const tr = view.state.tr;
    view.state.doc.descendants((node, pos) => {
      const image = imageNode(node, pos);
      const src = image && to.get(image.src);
      // Images are one position wide in either syntax, so positions stay put.
      if (src) tr.replaceWith(pos, pos + node.nodeSize, withSrc(image, src));
    });
    if (tr.docChanged) view.dispatch(tr);
  };
  /** Format › Image › Reload All Images: fetch each image again, then draw it anew. */
  const reloadImages = async () => {
    const urls = [...view.dom.querySelectorAll("img")].map((img) => img.src).filter((u) => u && !u.startsWith("data:"));
    await Promise.allSettled([...new Set(urls)].map((u) => fetch(u, { cache: "reload" })));
    redraw(view);
  };
  backend.onDiskChanged((id) => {
    if (id === opened.id)
      void reloadFromDisk("File content is changed by external applications. Reload content from disk ?").catch(report);
  });

  /** Save the document; false when the user cancelled choosing a file. */
  const save = async (saveAs: boolean) => {
    await source.flush();
    await sync.flush();
    const result = await backend.save(opened.id, saveAs);
    if (result) setUi("path", result.path);
    return result !== null;
  };

  /** The export page; built from the rendered document, which source mode hides. */
  /** `exported`: a file export rather than printing, which takes Preferences › Export's
   * extra HTML too. */
  const page = async (options: { target: string | null; plain?: boolean; print?: boolean; exported?: boolean }) => {
    const fromSource = source.active;
    if (fromSource) await toggleSource();
    try {
      const own = settings.exportTheme && settings.exportTheme !== ui.theme;
      const extra = options.exported && !options.plain;
      return await exportHtml(view, {
        docPath: ui.path,
        ...options,
        theme: own ? await themeCss(backend, settings.exportTheme) : null,
        pageBreak: settings.exportPageBreak,
        appendHead: extra ? settings.exportAppendHead : "",
        appendBody: extra ? settings.exportAppendBody : "",
      });
    } finally {
      if (fromSource) await toggleSource();
    }
  };

  const exportAs = async (format: "html" | "html-plain" | "pdf" | "image" | "pptx") => {
    if (format === "pptx" && !ui.deck) throw new Error("Only a Marp slide deck (marp: true in its front matter) exports to PowerPoint.");
    const [name, extension] =
      format === "pdf" ? ["PDF", "pdf"] : format === "image" ? ["PNG", "png"] : format === "pptx" ? ["PowerPoint", "pptx"] : ["HTML", "html"];
    const target = await backend.exportPath(opened.id, name, extension);
    if (!target) return;
    // A Marp deck exports its slides.
    if (ui.deck && format !== "image") {
      await sync.flush();
      const { text } = await backend.documentText(opened.id);
      const title = ui.path ? basename(ui.path).replace(/\.[^.]*$/, "") : "Slides";
      const print = format === "pdf" || format === "pptx";
      const deck = await deckPage(text, { title, docPath: ui.path, target, print });
      if (format === "pptx") await backend.exportSlidesPptx(target, deck.html, deck.width, deck.height, deck.notes);
      else if (print) await backend.exportSlidesPdf(target, deck.html, deck.width, deck.height);
      else await backend.writeExport(target, deck.html);
      return;
    }
    if (format === "pdf") await backend.exportPdf(target, await page({ target, print: true, exported: true }));
    else if (format === "image") await backend.exportImage(target, await page({ target }));
    else await backend.writeExport(target, await page({ target, plain: format === "html-plain", exported: true }));
  };

  const handleMenu = (id: string) => {
    switch (id) {
      case "export-html":
        return void exportAs("html").catch(exportFailed);
      case "export-html-plain":
        return void exportAs("html-plain").catch(exportFailed);
      case "export-pdf":
        return void exportAs("pdf").catch(exportFailed);
      case "export-image":
        return void exportAs("image").catch(exportFailed);
      case "export-slides-pptx":
        return void exportAs("pptx").catch(exportFailed);
      case "print":
        return void page({ target: null, print: true })
          .then((html) => backend.print(html))
          .catch(exportFailed);
      case "save":
        return void save(false);
      case "save-as":
        return void save(true);
      case "table":
        if (source.active) return;
        return setUi("tableDialog", true);
      case "ai-chat":
        return setUi({ aiChat: !ui.aiChat, slidePreview: false });
      case "present":
        if (!ui.deck || ui.presenting) return;
        setUi("slide", slideAt(view.state.doc, view.state.selection.head));
        return setUi("presenting", true);
      case "slide-preview":
        if (!ui.slidePreview) setUi("slide", slideAt(view.state.doc, view.state.selection.head));
        return setUi({ slidePreview: !ui.slidePreview, aiChat: false });
      case "ai-ask":
        if (source.active) return;
        return setUi("inlineAi", { instruction: "", run: false, seq: (ui.inlineAi?.seq ?? 0) + 1 });
      case "insert-local-images":
        return void insertLocalImages().catch(report);
      case "open-location":
        return void backend.revealDocument().catch(report);
      case "reveal-sidebar":
        setUi({ sidebarTab: "files", fileTree: true });
        return setUi("sidebar", true);
      case "delete-file": {
        const path = ui.path;
        if (!path) return;
        const name = path.slice(path.lastIndexOf("/") + 1);
        return void confirmDialog(`Move “${name}” to the Trash?`, "Move to Trash")
          .then((yes) => (yes ? backend.trashDocument().then(closeWindow) : undefined))
          .catch(report);
      }
      case "revert":
      case "reload":
        if (!ui.path) return;
        return void reloadFromDisk("Reload from disk? Unsaved changes will be discarded.").catch(report);
      case "toggle-sidebar":
        return setUi("sidebar", !ui.sidebar);
      case "outline":
        setUi("sidebarTab", "outline");
        return setUi("sidebar", true);
      case "articles":
      case "file-tree":
        setUi({ sidebarTab: "files", fileTree: id === "file-tree" });
        return setUi("sidebar", true);
      case "search":
        return toggleFileSearch(source.active ? "" : selectedText());
      case "quick-open":
        return setUi("quickOpen", !ui.quickOpen);
      case "focus-mode":
        setUi("focusMode", !ui.focusMode);
        return document.body.classList.toggle("on-focus-mode", ui.focusMode);
      case "typewriter-mode":
        setUi("typewriterMode", !ui.typewriterMode);
        return document.body.classList.toggle("ty-on-typewriter-mode", ui.typewriterMode);
      case "source-mode":
        return void toggleSource();
      case "close":
        return void closeWindow();
      case "paste-plain":
        if (source.active) return;
        return void backend.readClipboard().then((text) => text && view.pasteText(text), report);
      case "replace-next":
        return ui.search.open && ui.search.replace ? search.replace() : search.open(true);
      case "jump-line-start":
      case "jump-line-end":
        return window.getSelection()?.modify("move", id.endsWith("start") ? "backward" : "forward", "lineboundary");
      case "outline-popover":
        return setUi("outlinePopover", !ui.outlinePopover);
      case "word-count-popover":
        return setUi("wordCountPopover", !ui.wordCountPopover);
      case "line-endings-crlf":
      case "line-endings-lf":
        return void setLineEndings(id === "line-endings-crlf").catch(report);
      case "refresh-math":
        clearMathCache();
        return redraw(view);
      case "image-reveal":
      case "image-copy":
      case "image-delete":
      case "image-copy-to":
      case "image-move-to":
        if (source.active) return;
        return void imageFile(id).catch(report);
      case "image-syntax-markdown":
      case "image-syntax-html":
        if (source.active) return;
        return void switchImageSyntax(view, id === "image-syntax-html");
      case "image-root":
        if (source.active) return;
        return void pickFolder()
          .then((dir) => dir !== null && setFrontMatter("typora-root-url", folderValue(dir)))
          .catch(report);
      case "images-copy-all":
      case "images-move-all":
        if (source.active) return;
        return void relocateAllImages(id === "images-copy-all").catch(report);
      case "images-reload":
        if (source.active) return;
        return void reloadImages().catch(report);
      case "open-link": {
        const href = linkAt(view.state)?.attrs.href;
        return void (href && openLink(view, { openLink: (h) => backend.openLink(h) }, href));
      }
      case "find":
        return search.open(false);
      case "replace":
        return search.open(true);
      case "find-next":
        return search.step(1);
      case "find-previous":
        return search.step(-1);
      default:
        if (id.startsWith("ai:")) {
          const preset = PRESETS.find((p) => p.id === id.slice(3));
          if (!preset || source.active) return;
          // Translate waits for the language; the others run at once.
          const run = preset.id !== "translate";
          return setUi("inlineAi", { instruction: preset.instruction, run, seq: (ui.inlineAi?.seq ?? 0) + 1 });
        }
        if (id.startsWith("prompt:")) {
          if (source.active) return;
          const name = id.slice(7);
          return void backend
            .aiPrompts()
            .then((list) => {
              const prompt = list.find((p) => p.name === name);
              if (prompt) setUi("inlineAi", { instruction: prompt.instruction, run: true, seq: (ui.inlineAi?.seq ?? 0) + 1 });
            })
            .catch(report);
        }
        if (id.startsWith("theme:")) return void backend.setTheme(id.slice(6));
        if (id.startsWith("image-zoom:")) return void (!source.active && setImageZoom(view, Number(id.slice(11))));
        if (id.startsWith("image-insert:"))
          return void (!source.active && imageInsertRule(id.slice(13)).catch(report));
        // The other export formats go through Pandoc, from the core's text.
        if (id.startsWith("export-")) {
          return void Promise.all([source.flush(), sync.flush()])
            .then(() => backend.exportPandoc(opened.id, id.slice("export-".length)))
            .catch(exportFailed);
        }
        // In source mode, editing commands belong to CodeMirror.
        if (source.active) return source.command(id);
        runCommand(view, id);
    }
  };

  const closeWindow = async () => {
    if (!inTauri) return;
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  };

  if (inTauri) {
    const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    const { message } = await import("@tauri-apps/plugin-dialog");
    const win = getCurrentWebviewWindow();
    await win.listen<string>("menu", (e) => handleMenu(e.payload));
    // View › Readonly Mode: nothing edits the document, in either mode.
    await win.listen<boolean>("readonly", (e) => {
      setReadonly(view, e.payload);
      source.setReadonly(e.payload);
      document.body.classList.toggle("ty-readonly", e.payload);
    });
    await win.onCloseRequested(async (event) => {
      const keepOpen = () => {
        event.preventDefault();
        void backend.cancelQuit();
      };
      try {
        await source.flush();
        await sync.flush();
        if (!(await backend.isDirty(opened.id))) return;
        // With Auto Save, a document with a file is saved without asking.
        if (settings.autoSave && ui.path) {
          await save(false);
          return;
        }
        const name = ui.path ? basename(ui.path) : "Untitled";
        const answer = await message("Your changes will be lost if you don't save them.", {
          title: `Do you want to save the changes made to the document “${name}”?`,
          kind: "warning",
          buttons: { yes: "Save", no: "Don't Save", cancel: "Cancel" },
        });
        // "Don't Save" closes; the edits stay in a draft (src-tauri save.rs).
        if (answer === "No" || answer === "Don't Save") return;
        if ((answer === "Yes" || answer === "Save") && (await save(false))) return;
        keepOpen();
      } catch (e) {
        keepOpen();
        report(e);
      }
    });
  } else {
    // Browser build: no native menu, so the keymap covers editing; add save/sidebar keys.
    window.addEventListener("keydown", (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key === "s") {
        e.preventDefault();
        handleMenu(e.shiftKey ? "save-as" : "save");
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        handleMenu("toggle-sidebar");
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        handleMenu("quick-open");
      } else if (mod && e.key === "/") {
        e.preventDefault();
        handleMenu("source-mode");
      } else if (mod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        handleMenu(e.altKey ? "replace" : "find");
      } else if (mod && e.key.toLowerCase() === "g") {
        e.preventDefault();
        handleMenu(e.shiftKey ? "find-previous" : "find-next");
      } else if (e.key === "F8") handleMenu("focus-mode");
      else if (e.key === "F9") handleMenu("typewriter-mode");
    });
  }

  // Exposed for tests and debugging.
  Object.assign(window, { marpora: { view, sync, source, backend, handleMenu } });
}

/** The app opens document windows hidden until they show their document. */
function showWindow() {
  if (inTauri) void import("@tauri-apps/api/core").then(({ invoke }) => invoke("window_ready")).catch(report);
}

/** The editor's own direction, from the theme. */
function baseDirection(write: HTMLElement): "ltr" | "rtl" {
  return getComputedStyle(write).direction === "rtl" ? "rtl" : "ltr";
}

/** A yes/no question; the native dialog in the app, `confirm` in a browser. */
async function confirmDialog(text: string, okLabel: string): Promise<boolean> {
  if (!inTauri) return window.confirm(text);
  const { ask } = await import("@tauri-apps/plugin-dialog");
  return ask(text, { title: "Marpora", kind: "warning", okLabel, cancelLabel: "Cancel" });
}

/** An export or print that failed: log it and tell the user. */
function exportFailed(e: unknown) {
  report(e);
  if (!inTauri) return;
  const text = e instanceof Error ? e.message : String(e);
  void import("@tauri-apps/plugin-dialog").then(({ message }) =>
    message(text, { title: "Export failed", kind: "error" }),
  );
}


window.addEventListener("error", (e) => report(e.error ?? e.message));
window.addEventListener("unhandledrejection", (e) => report(e.reason));

main().catch((e: unknown) => {
  // A blank window explains nothing; show what went wrong.
  report(e);
  const pre = document.createElement("pre");
  pre.className = "startup-error";
  pre.textContent = `Marpora failed to start:\n${e instanceof Error ? (e.stack ?? e.message) : String(e)}`;
  document.body.append(pre);
  showWindow();
});
