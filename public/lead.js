// When a reader arrives from one of our emails (?lead=...), remember it so a later chat is linked to them.
(() => {
  try {
    const url = new URL(location.href);
    const lead = url.searchParams.get("lead");
    if (!lead) return;
    if (/^[A-Za-z0-9]{10}$/.test(lead)) localStorage.setItem("lunhaw-lead", lead);
    url.searchParams.delete("lead");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
  } catch (e) { /* storage can be blocked; nothing breaks */ }
})();
