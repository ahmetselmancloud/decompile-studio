export const api = window.reaStudio;

/** IPC çağrısını çalıştırır; hata fırlarsa kullanıcıya gösterir. */
export async function attempt(run) {
  try {
    await run();
  } catch (err) {
    alert(err?.message || String(err));
  }
}

/** Dışa aktarma sonucunu klasörde gösterir. */
export function revealExport(run) {
  return attempt(async () => {
    const res = await run();
    if (res?.path) await api.openPathInExplorer(res.path);
    else alert(res?.error || "Dışa aktarma başarısız.");
  });
}
