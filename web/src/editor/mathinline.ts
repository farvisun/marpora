// Inline `$…$` math (when the flavor enables it) with Typora's markup: the formula,
// and while the node is selected, its TeX as editable text (Typora shows it in a
// `script` element) with the rendered preview under it.
//
// The node is an atom whose TeX lives in the `tex` attr; the TeX box is outside
// ProseMirror's content, like a fence's language box, and writes the attr back.

import type { Node as PMNode } from "prosemirror-model";
import { NodeSelection, Selection, TextSelection } from "prosemirror-state";
import type { EditorView, NodeView } from "prosemirror-view";
import { renderTex } from "../math";

/** Views whose formula has not come near the screen yet, by their element. */
const waiting = new Map<Element, InlineMathView>();

/**
 * Formulas render when they first come near the screen, so a long document does not
 * convert (and hold the SVG of) every formula up front, as diagrams do.
 */
const observer =
  typeof IntersectionObserver === "undefined"
    ? null
    : new IntersectionObserver(
        (entries) => {
          for (const e of entries) if (e.isIntersecting) waiting.get(e.target)?.reveal();
        },
        { rootMargin: "800px 0px" },
      );

/** Render every inline formula now (export and print need them all). */
export function revealAllInlineMath() {
  for (const v of [...waiting.values()]) v.reveal();
}

export class InlineMathView implements NodeView {
  dom: HTMLElement;
  private before: HTMLElement;
  private after: HTMLElement;
  private container: HTMLElement;
  private source: HTMLElement;
  private preview: HTMLElement;
  private shown: string | null = null;
  /** The rendered formula, copied into the preview only while it shows (memory). */
  private rendered: Node | null = null;
  /** Whether the formula came near the screen, so it renders. */
  private near = observer === null;

  constructor(
    private node: PMNode,
    private view: EditorView,
    private getPos: () => number | undefined,
  ) {
    this.dom = document.createElement("span");
    this.dom.className = "md-inline-math";
    this.dom.setAttribute("md-inline", "math");
    this.dom.contentEditable = "false";

    this.before = meta("before");
    this.after = meta("after");
    this.container = document.createElement("span");
    this.container.className = "md-inline-math-container";
    this.source = document.createElement("script");
    this.source.setAttribute("type", "math/tex");
    this.source.contentEditable = "plaintext-only";
    this.source.spellcheck = false;
    this.container.append(this.source);

    this.preview = document.createElement("span");
    this.preview.className = "code-tooltip md-inline-math-preview";
    this.preview.contentEditable = "false";

    this.dom.append(this.before, this.container, this.after, this.preview);
    this.dom.addEventListener("mousedown", (e) => this.select(e));
    this.source.addEventListener("input", () => this.setTex(this.source.textContent ?? ""));
    this.source.addEventListener("keydown", (e) => this.keydown(e));
    if (observer) {
      waiting.set(this.dom, this);
      observer.observe(this.dom);
    }
    this.sync();
  }

  private sync() {
    const { tex, display } = this.node.attrs;
    const fence = display ? "$$" : "$";
    this.before.textContent = fence;
    this.after.textContent = fence;
    if (document.activeElement !== this.source) this.source.textContent = tex;
    if (this.near) void this.render(tex);
  }

  /** The formula came near the screen (or is needed): render it from now on. */
  reveal() {
    if (this.near) return;
    this.near = true;
    this.forget();
    void this.render(this.node.attrs.tex);
  }

  private forget() {
    waiting.delete(this.dom);
    observer?.unobserve(this.dom);
  }

  destroy() {
    this.forget();
  }

  private async render(tex: string) {
    if (tex === this.shown) return;
    const { node } = await renderTex(tex, false);
    if (tex !== this.node.attrs.tex) return;
    this.shown = tex;
    this.container.querySelector("mjx-container")?.remove();
    this.container.append(node.cloneNode(true));
    this.rendered = node;
    this.fillPreview();
  }

  /** The preview under the TeX shows only while the node is selected (`md-expand`). */
  private fillPreview() {
    const shown = this.dom.classList.contains("md-expand");
    if (shown && this.rendered) this.preview.replaceChildren(this.rendered.cloneNode(true));
    else if (!shown) this.preview.replaceChildren();
  }

  private setTex(tex: string) {
    const pos = this.getPos();
    if (pos === undefined || tex === this.node.attrs.tex) return;
    const tr = this.view.state.tr.setNodeAttribute(pos, "tex", tex);
    this.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, pos)));
  }

  /** A click on the formula selects the node, which opens its TeX. */
  private select(e: MouseEvent) {
    // Readonly Mode: a formula is only shown (a link in it opens with a click).
    if (e.button !== 0 || !this.view.editable || this.source.contains(e.target as Node)) return;
    e.preventDefault();
    const pos = this.getPos();
    if (pos === undefined) return;
    this.view.dispatch(this.view.state.tr.setSelection(NodeSelection.create(this.view.state.doc, pos)));
    this.focusSource();
  }

  /** Put the caret at the end of the TeX. */
  private focusSource() {
    if (document.activeElement === this.source || !this.view.editable) return;
    this.source.focus();
    const range = document.createRange();
    range.selectNodeContents(this.source);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }

  /** Arrows past the ends of the TeX, Enter and Escape return to the text around it. */
  private keydown(e: KeyboardEvent) {
    const sel = window.getSelection();
    const len = this.source.textContent?.length ?? 0;
    const at = sel && sel.isCollapsed && this.source.contains(sel.anchorNode) ? sel.anchorOffset : -1;
    let side: -1 | 1 | 0 = 0;
    if (e.key === "Enter" || e.key === "Escape" || e.key === "ArrowDown") side = 1;
    else if (e.key === "ArrowUp") side = -1;
    else if (e.key === "ArrowRight" && at === len) side = 1;
    else if (e.key === "ArrowLeft" && at === 0) side = -1;
    if (!side) return;
    e.preventDefault();
    const pos = this.getPos();
    if (pos === undefined) return;
    const { doc } = this.view.state;
    const $pos = doc.resolve(side > 0 ? pos + this.node.nodeSize : pos);
    const sel2 = $pos.parent.inlineContent ? TextSelection.create(doc, $pos.pos) : Selection.near($pos, side);
    this.view.dispatch(this.view.state.tr.setSelection(sel2));
    this.view.focus();
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.sync();
    return true;
  }

  selectNode() {
    this.dom.classList.add("md-expand");
    this.reveal();
    this.fillPreview();
    // Selected from the keyboard: into the TeX once ProseMirror has placed its selection.
    requestAnimationFrame(() => {
      if (this.dom.classList.contains("md-expand")) this.focusSource();
    });
  }

  deselectNode() {
    this.dom.classList.remove("md-expand");
    this.fillPreview();
  }

  stopEvent(event: Event): boolean {
    return this.source.contains(event.target as Node);
  }

  ignoreMutation(): boolean {
    return true;
  }
}

function meta(side: string): HTMLElement {
  const e = document.createElement("span");
  e.className = `md-meta md-${side}`;
  return e;
}
