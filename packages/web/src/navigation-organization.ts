import type { NavigationAssignment, NavigationStateResponse } from "@ff/shared";

export type NavigationItemKind = NavigationAssignment["itemKind"];

export interface NavigationOrganization extends NavigationStateResponse {}

export function navigationItemKey(itemKind: NavigationItemKind, itemId: string): string {
  return `${itemKind}:${itemId}`;
}

function stablePosition<T extends { position: number }>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => left.position - right.position);
}

/**
 * Normalize only client-held layout order. Membership is never inferred from
 * titles or hierarchy, so a stale sidebar response cannot move real data.
 */
export function normalizeNavigationOrganization(state: NavigationOrganization): NavigationOrganization {
  const sectionIds = new Set<string>();
  const sections = stablePosition(state.sections).filter((section) => {
    if (!section.id || sectionIds.has(section.id)) return false;
    sectionIds.add(section.id);
    return true;
  }).map((section, position) => ({ ...section, position }));
  const assignmentKeys = new Set<string>();
  const assignments: NavigationAssignment[] = [];
  for (const section of sections) {
    const siblings = stablePosition(state.assignments.filter((assignment) => assignment.sectionId === section.id));
    for (const assignment of siblings) {
      const key = navigationItemKey(assignment.itemKind, assignment.itemId);
      if (!assignment.itemId || assignmentKeys.has(key)) continue;
      assignmentKeys.add(key);
      assignments.push({ ...assignment, position: assignments.filter((item) => item.sectionId === section.id).length });
    }
  }
  return { revision: state.revision, sections, assignments };
}

export function assignmentsForSection(state: NavigationOrganization, sectionId: string): NavigationAssignment[] {
  return normalizeNavigationOrganization(state).assignments.filter((assignment) => assignment.sectionId === sectionId);
}

export function assignmentForItem(
  state: NavigationOrganization,
  itemKind: NavigationItemKind,
  itemId: string,
): NavigationAssignment | undefined {
  return normalizeNavigationOrganization(state).assignments.find((assignment) => assignment.itemKind === itemKind && assignment.itemId === itemId);
}

export function moveNavigationSection(
  state: NavigationOrganization,
  sectionId: string,
  direction: "up" | "down",
): NavigationOrganization {
  const next = normalizeNavigationOrganization(state);
  const index = next.sections.findIndex((section) => section.id === sectionId);
  const target = index + (direction === "up" ? -1 : 1);
  if (index < 0 || target < 0 || target >= next.sections.length) return next;
  const sections = [...next.sections];
  [sections[index], sections[target]] = [sections[target]!, sections[index]!];
  return normalizeNavigationOrganization({ ...next, sections: sections.map((section, position) => ({ ...section, position })) });
}

/** Move an item between custom sections, or insert it at the end of its new section. */
export function placeNavigationItem(
  state: NavigationOrganization,
  item: Pick<NavigationAssignment, "itemKind" | "itemId">,
  sectionId: string,
): NavigationOrganization {
  const next = normalizeNavigationOrganization(state);
  if (!next.sections.some((section) => section.id === sectionId) || !item.itemId) return next;
  const key = navigationItemKey(item.itemKind, item.itemId);
  const assignments = next.assignments.filter((assignment) => navigationItemKey(assignment.itemKind, assignment.itemId) !== key);
  assignments.push({ ...item, sectionId, position: assignments.filter((assignment) => assignment.sectionId === sectionId).length });
  return normalizeNavigationOrganization({ ...next, assignments });
}

export function removeNavigationItem(
  state: NavigationOrganization,
  item: Pick<NavigationAssignment, "itemKind" | "itemId">,
): NavigationOrganization {
  const key = navigationItemKey(item.itemKind, item.itemId);
  return normalizeNavigationOrganization({
    ...state,
    assignments: state.assignments.filter((assignment) => navigationItemKey(assignment.itemKind, assignment.itemId) !== key),
  });
}

export function moveNavigationItem(
  state: NavigationOrganization,
  item: Pick<NavigationAssignment, "itemKind" | "itemId">,
  direction: "up" | "down",
): NavigationOrganization {
  const next = normalizeNavigationOrganization(state);
  const key = navigationItemKey(item.itemKind, item.itemId);
  const current = next.assignments.find((assignment) => navigationItemKey(assignment.itemKind, assignment.itemId) === key);
  if (!current) return next;
  const siblings = assignmentsForSection(next, current.sectionId);
  const index = siblings.findIndex((assignment) => navigationItemKey(assignment.itemKind, assignment.itemId) === key);
  const target = index + (direction === "up" ? -1 : 1);
  if (index < 0 || target < 0 || target >= siblings.length) return next;
  [siblings[index], siblings[target]] = [siblings[target]!, siblings[index]!];
  const replacement = new Map(siblings.map((assignment, position) => [navigationItemKey(assignment.itemKind, assignment.itemId), { ...assignment, position }]));
  return normalizeNavigationOrganization({
    ...next,
    assignments: next.assignments.map((assignment) => replacement.get(navigationItemKey(assignment.itemKind, assignment.itemId)) ?? assignment),
  });
}
