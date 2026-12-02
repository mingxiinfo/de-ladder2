// Adapted from prod 80c3a6b architecture/mx-launcher/demos/mx-h2i/src/host-resolve-failover.cjs.
// The typed profile owns the addresses. Selection changes API transport only;
// logical origin, TLS identity, WireGuard peer and lease remain unchanged.
export function createApiAddressSelector(addresses = []) {
  const targets = [null, ...addresses]; // null uses normal DNS for the imported origin.
  let preferred = null;
  return {
    targets: () => preferred === null ? [...targets] : [preferred, ...targets.filter(target => target !== preferred)],
    remember: target => { if (!targets.includes(target)) throw new Error('Unapproved API address'); preferred = target; },
    forget: () => { preferred = null; }
  };
}
