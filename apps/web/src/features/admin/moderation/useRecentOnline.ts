import { computed, ref } from "vue";
import type { RecentOnlineTestimony } from "@ac/shared";
import { api } from "@/shared/api/client";

/** The most testimonies one removal request takes (the API's limit). */
const DELETE_BATCH = 100;

/**
 * The online testimonies their witness validated in the last 14 days (super
 * admins), the ones ticked, and their removal: a hundred per request.
 */
export function useRecentOnline() {
  const testimonies = ref<RecentOnlineTestimony[]>([]);
  const loading = ref(false);
  const failed = ref(false);
  const selected = ref(new Set<string>());

  const allSelected = computed(
    () => testimonies.value.length > 0 && selected.value.size === testimonies.value.length,
  );

  async function refresh() {
    loading.value = true;
    failed.value = false;
    try {
      testimonies.value = await api.get<RecentOnlineTestimony[]>(
        "/api/testimonies/admin/online-recent",
        true,
      );
      // A testimony gone meanwhile is no longer ticked.
      const left = new Set(testimonies.value.map((t) => t.id));
      selected.value = new Set([...selected.value].filter((id) => left.has(id)));
    } catch {
      failed.value = true;
    } finally {
      loading.value = false;
    }
  }

  function toggle(id: string) {
    const next = new Set(selected.value);
    if (!next.delete(id)) next.add(id);
    selected.value = next;
  }

  function toggleAll() {
    selected.value = allSelected.value ? new Set() : new Set(testimonies.value.map((t) => t.id));
  }

  /** Removes the ticked testimonies; how many went. Throws the first refusal. */
  async function deleteSelected(): Promise<number> {
    const ids = [...selected.value];
    let deleted = 0;
    try {
      for (let i = 0; i < ids.length; i += DELETE_BATCH) {
        const res = await api.post<{ deleted: number }>("/api/testimonies/admin/delete-many", {
          ids: ids.slice(i, i + DELETE_BATCH),
        });
        deleted += res.deleted;
      }
    } finally {
      await refresh();
    }
    return deleted;
  }

  return {
    testimonies,
    loading,
    failed,
    selected,
    allSelected,
    refresh,
    toggle,
    toggleAll,
    deleteSelected,
  };
}
