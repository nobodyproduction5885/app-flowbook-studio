import './recovery-acceptance-ui.js';
import './native-table-integration.js';
import './native-refresh-integration.js';
import './native-auto-refresh-integration.js';

// The primary application owns #modal-root. The reliability integration installs one
// document-level capture listener; wrap that listener so established modal actions
// continue to reach app.js without being claimed by the supplemental workflow module.
const nativeAddEventListener = document.addEventListener;
let waitingForReliabilityClickListener = true;

document.addEventListener = function addScopedEventListener(type, listener, options) {
  const capture = options === true || Boolean(options && typeof options === 'object' && options.capture);
  if (waitingForReliabilityClickListener && type === 'click' && capture && typeof listener === 'function') {
    waitingForReliabilityClickListener = false;
    document.addEventListener = nativeAddEventListener;
    const scopedListener = function scopedReliabilityClick(event) {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('#modal-root [data-modal-action]')) return;
      return listener.call(this, event);
    };
    return nativeAddEventListener.call(this, type, scopedListener, options);
  }
  return nativeAddEventListener.call(this, type, listener, options);
};
