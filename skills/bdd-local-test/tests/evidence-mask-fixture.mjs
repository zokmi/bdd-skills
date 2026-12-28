import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

/** 即使外框相同，每次建立的遮罩節點仍有獨立身分。 */
export function maskNode(box = { x: 8, y: 12, width: 40, height: 16 }) {
  return { isConnected: true, getBoundingClientRect: () => box };
}

/** 模擬可見的遮罩定位器，讓實際命令在獨立環境比較目前節點與原來的參照。 */
export function maskLocator({ visible = () => true, nodes, checked, handles = new Map() } = {}) {
  const stable = maskNode();
  const current = nodes ?? (() => visible() ? [stable] : []);
  return {
    filter(options) { assert.equal(options.visible, true); return this; },
    isVisible: () => current().length > 0,
    count() { checked?.(); return current().length; },
    /** 保留本次查詢的節點，後續重新定位時不刷新已交付的參照。 */
    async elementHandles() {
      return current().map(node => {
        const handle = { dispose() { handles.delete(handle); } };
        handles.set(handle, node);
        return handle;
      });
    },
    /** 與瀏覽器一致，將傳入的控制代碼還原為節點，並隔離宿主的閉包。 */
    async evaluateAll(fn, originals) {
      checked?.();
      const evaluate = runInNewContext('(' + fn + ')', { window: { scrollX: 0, scrollY: 0 } });
      return evaluate(current(), originals.map(handle => handles.get(handle)));
    },
  };
}
