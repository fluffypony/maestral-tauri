export type Child = Node | string | number | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);

  for (const [name, value] of Object.entries(attributes)) {
    if (value == null) continue;
    if (name === "className") {
      element.className = String(value);
    } else if (name === "text") {
      element.textContent = String(value);
    } else if (
      name === "checked" ||
      name === "disabled" ||
      name === "indeterminate" ||
      name === "selected" ||
      name === "spellcheck"
    ) {
      Reflect.set(element, name, Boolean(value));
    } else if (name === "value") {
      Reflect.set(element, name, value);
    } else if (name.startsWith("on") && typeof value === "function") {
      element.addEventListener(name.slice(2).toLowerCase(), value as EventListener);
    } else if (name === "dataset" && typeof value === "object") {
      Object.assign(element.dataset, value);
    } else if (name.startsWith("aria-")) {
      element.setAttribute(name, String(value));
    } else if (value !== false) {
      element.setAttribute(name, value === true ? "" : String(value));
    }
  }

  append(element, children);
  return element;
}

export function append(parent: ParentNode, children: Child[]): void {
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}
