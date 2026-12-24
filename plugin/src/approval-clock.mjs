// Additional wall time belongs only to live approvals. The base deadline keeps
// running during normal work, and overlapping waits are credited exactly once.
export function approvalClock(until,reserve,now=Date.now) {
  const stop=new AbortController(), ceiling=until+reserve;
  let waiting, timer;
  function arm() {
    clearTimeout(timer);
    const ms=(waiting===undefined?until:ceiling)-now();
    if (ms<=0) return stop.abort();
    timer=setTimeout(()=>stop.abort(),ms);
    timer.unref();
  }
  arm();
  return {
    signal:stop.signal,ceiling,get deadline(){return until;},
    waiting(active) {
      const at=now();
      if (stop.signal.aborted) return;
      if (active && waiting===undefined) {
        if (at>=until) return stop.abort();
        waiting=at;
      } else if (!active && waiting!==undefined) {
        until=Math.min(ceiling,until+Math.max(0,at-waiting));
        waiting=undefined;
      }
      arm();
    },
    close(){clearTimeout(timer)}
  };
}
