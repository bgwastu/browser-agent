// ---------------------------------------------------------------- tabs and groups
const GROUP_COLORS = ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange", "grey"];
/** The same agent name always gets the same color. */
function groupColor(agent) {
  let hash = 0;
  for (const char of agent) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}
/** Puts a tab into the group titled with the agent's name in its window, creating the group if needed. */
async function groupTab(tabId, agent) {
  const tab = await chrome.tabs.get(tabId);
  const [existing] = await chrome.tabGroups.query({ title: agent, windowId: tab.windowId });
  if (existing !== undefined) {
    if (tab.groupId !== existing.id) await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id });
    return;
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
  await chrome.tabGroups.update(groupId, { title: agent, color: groupColor(agent), collapsed: false });
}
async function groupTitles(windowIds) {
  const groups =
    windowIds !== undefined
      ? (await Promise.all(windowIds.map((windowId) => chrome.tabGroups.query({ windowId }).catch(() => [])))).flat()
      : await chrome.tabGroups.query({}).catch(() => []);
  return new Map(groups.map((group) => [group.id, group.title ?? ""]));
}
function tabSummary(tab, groups) {
  const group = tab.groupId !== undefined && tab.groupId !== -1 ? groups.get(tab.groupId) : undefined;
  return {
    tab_id: tab.id ?? -1,
    window_id: tab.windowId,
    discarded: !!tab.discarded,
    frozen: !!tab.frozen,
    title: tab.title ?? "",
    url: tab.url || tab.pendingUrl || "",
    ...(group !== undefined ? { group } : {}),
    active: tab.active,
  };
}
async function existingTab(tabId) {
  if (typeof tabId !== "number")
    throw new Error("Use a numeric tab_id from the tabs tool or a navigate step.");
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab === null) throw new Error(`Tab ${tabId} is closed. Use the tabs tool to find open tabs.`);
  return tabId;
}

export { groupTab, groupTitles, tabSummary, existingTab };
