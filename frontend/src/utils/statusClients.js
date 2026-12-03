/** Empty clients means the status is shared (Fresh, RNP, UTC, and similar). */
export function statusMatchesClient(status, clientKey) {
  const clients = status?.clients || [];
  if (!clients.length) return true;
  if (!clientKey) return false;
  return clients.includes(clientKey);
}

export function statusesForClient(statuses, clientKey, currentKey) {
  const rows = (statuses || []).filter((status) => statusMatchesClient(status, clientKey) || status.key === currentKey);
  return rows;
}

export function statusesForStaff(statuses, user) {
  if (!user || ['OWNER', 'SUPER_ADMIN', 'ADMIN'].includes(user.role)) return statuses || [];
  const mine = user.managingClients || [];
  if (!mine.length) return (statuses || []).filter((status) => !(status.clients || []).length);
  return (statuses || []).filter((status) => {
    const clients = status.clients || [];
    if (!clients.length) return true;
    return clients.some((key) => mine.includes(key));
  });
}
