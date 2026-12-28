// Sık gelen olayları seyrelten ve sırası karışan yanıtları ayıklayan küçük yardımcılar (DOM'a dokunmaz).

/** Art arda çağrılarda `fn` en çok `ms`de bir çalışır; son çağrı hiçbir zaman kaybolmaz. */
export function throttle(fn, ms) {
  let timer = null;
  let last = -Infinity;
  return () => {
    timer ??= setTimeout(() => {
      timer = null;
      fn();
      last = Date.now();
    }, Math.max(0, last + ms - Date.now()));
  };
}

/** Günlük metni `max` karakteri aşınca en eski satırları atar. */
export function capLog(text, max = 40_000) {
  if (text.length <= max) return text;
  const tail = text.slice(-max);
  const lineEnd = tail.indexOf("\n");
  return lineEnd >= 0 && lineEnd < tail.length - 1 ? tail.slice(lineEnd + 1) : tail;
}

/** Yalnızca en son çağrının sonucunu `{ value }` olarak verir; arada yenisi başladıysa null. */
export function latestOnly(load) {
  let newest = 0;
  return async (key) => {
    const mine = ++newest;
    try {
      const value = await load(key);
      return mine === newest ? { value } : null;
    } catch (err) {
      if (mine === newest) throw err;
      return null;
    }
  };
}
