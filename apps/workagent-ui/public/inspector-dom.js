/** 白盒的纯 DOM 构建函数，模型文字仅通过文本节点展示。 */
function el(tag, props, children) {
  const n = document.createElement(tag);
  if (props) {
    for (const k of Object.keys(props)) {
      const v = props[k];
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = String(v); // 【定】只走 textContent
      /**
       * 【定】样式走 **CSSOM**，不走 `style="..."` 属性。
       *
       * 我们自己的 CSP 是 `style-src 'self'`（不含 `unsafe-inline`），
       * 而它同时管着**内联 style 属性**。实测：属性字符串老老实实进了 DOM
       * （`getAttribute("style") === "width:95%"`），但 `el.style.length === 0`
       * —— 声明被丢掉了。八条预算轴因此**全部渲染成满格**（`<i>` 是
       * display:block，没有宽度约束就占满父元素），一个说假话的白盒。
       *
       * CSSOM 赋值不受 CSP 约束（实测 `el.style.width = "42%"` 后 length 变 1）。
       * 边界 grep 第 11 条钉住这件事：`public/` 里不得再出现 style 属性写法。
       */
      else if (k === "css") Object.assign(n.style, v);
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const c of children || []) {
    if (c === null || c === undefined || c === false) continue;
    n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return n;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n) + "\n…（预览截断，共 " + s.length + " 字符）" : s;
}

export { clear, el, truncate };
