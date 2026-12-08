import { useEffect, useRef } from "react";
import type { CompositionEvent, KeyboardEvent, RefObject } from "react";

type Snapshot = { value: string; start: number; end: number };

// 连续输入合并为一个撤销步骤的时间窗口（毫秒）
const GROUP_MS = 700;
const MAX_HISTORY = 200;

/**
 * 给受控输入框提供可靠的 Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y。
 *
 * 浏览器原生的撤销栈在 React 受控输入 + 程序化清空（发送后 setInputText("")、
 * /compact、prefill 等）之后会失效；这里维护一份独立快照栈，保证这些场景也能回退。
 *
 * 用法：
 *   onChange 里先调用 noteTyping()，再 setValue(...)
 *   其他所有程序化 setValue(...) 不需要标记，会被当成“新步骤”
 */
export function useUndoInput(
  value: string,
  setValue: (next: string) => void,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
) {
  const historyRef = useRef<Snapshot[]>([]);
  const indexRef = useRef(-1);
  const lastPushAtRef = useRef(0);
  const restoringRef = useRef(false);
  const composingRef = useRef(false);
  const typingIntentRef = useRef(false);
  const typingChainRef = useRef(false);

  const makeSnapshot = (nextValue: string, selection?: { start: number; end: number }): Snapshot => {
    const el = textareaRef.current;
    return {
      value: nextValue,
      start: selection?.start ?? el?.selectionStart ?? nextValue.length,
      end: selection?.end ?? el?.selectionEnd ?? nextValue.length,
    };
  };

  const record = (
    nextValue: string,
    opts?: { typing?: boolean; forceNew?: boolean; selection?: { start: number; end: number } },
  ) => {
    const history = historyRef.current;
    const next = makeSnapshot(nextValue, opts?.selection);

    if (indexRef.current < 0) {
      history.push(next);
      indexRef.current = 0;
      lastPushAtRef.current = Date.now();
      typingChainRef.current = false;
      return;
    }

    const current = history[indexRef.current];
    if (current.value === nextValue) return;

    const now = Date.now();
    const elapsed = now - lastPushAtRef.current;
    const isTyping = !!opts?.typing && !opts?.forceNew;
    const smallChange = Math.abs(nextValue.length - current.value.length) <= 1;
    // 只有“连续的单个字符输入 + 上一次也是手打”才合并，避免把程序化写入吞进同一个步骤
    const merge = isTyping && typingChainRef.current && smallChange && elapsed <= GROUP_MS;

    // 任何新输入都丢弃 redo 分支
    history.length = indexRef.current + 1;

    if (merge) {
      history[indexRef.current] = next;
      typingChainRef.current = true;
    } else {
      history.push(next);
      if (history.length > MAX_HISTORY) history.shift();
      indexRef.current = history.length - 1;
      // 粘贴/大段删除后不把后续输入合并进来，保证它们能分别撤销
      typingChainRef.current = isTyping && smallChange;
    }
    lastPushAtRef.current = now;
  };

  // 覆盖所有 value 变化：手打、粘贴、发送后清空、prefill、/compact 等
  useEffect(() => {
    if (restoringRef.current) {
      restoringRef.current = false;
      return;
    }
    const typing = typingIntentRef.current;
    typingIntentRef.current = false;
    if (composingRef.current) return;
    record(value, { typing });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const restore = (snap: Snapshot) => {
    restoringRef.current = true;
    typingChainRef.current = false;
    setValue(snap.value);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      restoringRef.current = false;
      if (!el) return;
      const start = Math.min(snap.start, snap.value.length);
      const end = Math.min(Math.max(snap.end, start), snap.value.length);
      el.focus();
      el.setSelectionRange(start, end);
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, 120) + "px";
    });
  };

  const undo = () => {
    if (indexRef.current <= 0) return false;
    indexRef.current -= 1;
    restore(historyRef.current[indexRef.current]);
    return true;
  };

  const redo = () => {
    if (indexRef.current >= historyRef.current.length - 1) return false;
    indexRef.current += 1;
    restore(historyRef.current[indexRef.current]);
    return true;
  };

  const noteTyping = () => { typingIntentRef.current = true; };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || (e.nativeEvent as any).isComposing) return false;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;

    const key = e.key.toLowerCase();
    if (key === "z" && !e.shiftKey) {
      e.preventDefault();
      undo();
      return true;
    }
    if ((key === "z" && e.shiftKey) || key === "y") {
      e.preventDefault();
      redo();
      return true;
    }
    return false;
  };

  const onCompositionStart = () => { composingRef.current = true; };

  const onCompositionEnd = (e: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    // 中文/日文输入法：组合期间不记录中间态，结束时把最终结果单独记为一个步骤
    record(e.currentTarget.value, {
      typing: true,
      forceNew: true,
      selection: { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd },
    });
    lastPushAtRef.current = Date.now();
  };

  return { onKeyDown, onCompositionStart, onCompositionEnd, noteTyping };
}
