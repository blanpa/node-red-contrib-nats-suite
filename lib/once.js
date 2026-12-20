'use strict';

// Wraps an async opener (bucket, store): concurrent callers share one pending
// call and later callers get its cached result. A failure is not cached, so
// the next call opens again. reset() forgets the result (node close).
function once(open) {
  let pending = null;
  const get = () => {
    if (!pending) {
      const attempt = (async () => open())();
      pending = attempt;
      attempt.catch(() => {
        if (pending === attempt) pending = null;
      });
    }
    return pending;
  };
  get.reset = () => {
    pending = null;
  };
  return get;
}

module.exports = { once };
