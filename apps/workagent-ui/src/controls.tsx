import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export function Modal({ title, close, children, wide }: {
  title: string;
  close: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector<HTMLElement>("[data-focus]")?.focus();
    return () => el.close();
  }, []);
  return <dialog ref={dialog} aria-labelledby={heading} className={wide ? "modal wide" : "modal"}
    onCancel={(event) => { event.preventDefault(); close(); }}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="dialog-content">
      <header><h2 id={heading}>{title}</h2><button className="icon" aria-label="关闭" onClick={close}><X /></button></header>
      {children}
    </div>
  </dialog>;
}

export function Menu({ label, trigger, className, testId, disabled, children, align = "right", above = false }: {
  label: string;
  trigger: ReactNode;
  className?: string;
  testId?: string;
  disabled?: boolean;
  children: ReactNode;
  align?: "left" | "right";
  above?: boolean;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const menuId = useId();
  useLayoutEffect(() => {
    if (!open) return;
    const box = panel.current!;
    const control = anchor.current!;
    const rect = control.getBoundingClientRect();
    const left = align === "left" ? rect.left : rect.right - box.offsetWidth;
    const up = above ? rect.top > box.offsetHeight : rect.bottom + box.offsetHeight > innerHeight && rect.top > box.offsetHeight;
    const top = up ? rect.top - box.offsetHeight - 6 : rect.bottom + 6;
    box.style.left = Math.max(8, Math.min(left, innerWidth - box.offsetWidth - 8)) + "px";
    box.style.top = Math.max(8, Math.min(top, innerHeight - box.offsetHeight - 8)) + "px";
    const close = () => setOpen(false);
    const outside = (e: Event) => {
      if (e.target instanceof Node && !box.contains(e.target) && !control.contains(e.target)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
        control.focus();
      }
      if (["ArrowDown", "ArrowUp"].includes(e.key)) {
        const items = Array.from(box.querySelectorAll<HTMLButtonElement>("button:enabled"));
        if (!items.length) return;
        e.preventDefault();
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", key);
    };
  }, [open, align, above]);
  return <>
    <button type="button" ref={anchor} aria-label={label} aria-expanded={open} aria-controls={open ? menuId : undefined}
      className={className || "icon"} data-testid={testId} title={label} disabled={disabled}
      onClick={() => setOpen(!open)}>{trigger}</button>
    {open && createPortal(
      <div id={menuId} ref={panel} role="group" aria-label={label} className="popover"
        onClick={(e) => { if ((e.target as Element).closest("button")) setOpen(false); }}>{children}</div>, document.body)}
  </>;
}

export function Foot({ close, submit, disabled = false, testId, danger }: {
  close: () => void; submit: string; disabled?: boolean; testId?: string; danger?: boolean;
}) {
  return <footer className="dialog-foot">
    <button type="button" className="secondary" onClick={close}>取消</button>
    <button type="submit" data-testid={testId} className={danger ? "primary destructive" : "primary"}
      disabled={disabled}>{submit}</button>
  </footer>;
}

export function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}
