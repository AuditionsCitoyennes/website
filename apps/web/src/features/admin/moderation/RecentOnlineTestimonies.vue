<script setup lang="ts">
import { onMounted, ref } from "vue";
import { ApiError } from "@/shared/api/client";
import { formatDateShort } from "@/shared/format/dates";
import { useToast } from "@/shared/ui/toast/useToast";
import { useRecentOnline } from "./useRecentOnline";

const emit = defineEmits<{
  /** Testimonies were removed: the auditions' list may have changed. */
  deleted: [];
}>();

const { toast } = useToast();
const {
  testimonies,
  visible,
  loading,
  failed,
  selected,
  allSelected,
  refresh,
  toggle,
  toggleAll,
  showRest,
  deleteSelected,
} = useRecentOnline();
const deleting = ref(false);

onMounted(refresh);

async function handleDelete() {
  const n = selected.value.size;
  if (n === 0) return;
  const question =
    n > 1
      ? `Supprimer ces ${n} témoignages ? Cette suppression est définitive.`
      : "Supprimer ce témoignage ? Cette suppression est définitive.";
  if (!confirm(question)) return;
  deleting.value = true;
  try {
    const deleted = await deleteSelected();
    toast({
      title: "Succès!",
      description: deleted > 1 ? `${deleted} témoignages supprimés` : "Témoignage supprimé",
    });
    emit("deleted");
  } catch (e) {
    toast({
      title: "Erreur",
      description: e instanceof ApiError ? e.message : "Une erreur est survenue",
      variant: "destructive",
    });
    emit("deleted");
  } finally {
    deleting.value = false;
  }
}
</script>

<template>
  <section class="admin-card">
    <h2 class="admin-card-title">
      Témoignages en ligne récents{{ testimonies.length > 0 ? ` (${testimonies.length})` : "" }}
    </h2>
    <p class="admin-card-desc">
      Envoyés depuis le formulaire et validés par leur auteur ces 14 derniers jours
    </p>

    <div v-if="loading && testimonies.length === 0" class="state">
      <span class="spinner" aria-label="Chargement"></span>
    </div>
    <p v-else-if="failed" class="empty">
      Les témoignages n'ont pas pu être chargés.
      <button type="button" class="ac-btn ac-btn--outline ac-btn--sm" @click="refresh">
        Réessayer
      </button>
    </p>
    <template v-else-if="testimonies.length > 0">
      <div class="tools">
        <label class="pick">
          <input type="checkbox" :checked="allSelected" @change="toggleAll" />
          Tout sélectionner
        </label>
        <button
          type="button"
          class="ac-btn ac-btn--danger ac-btn--sm"
          :disabled="selected.size === 0 || deleting"
          @click="handleDelete"
        >
          <span v-if="deleting" class="spinner"></span>
          Supprimer la sélection{{ selected.size > 0 ? ` (${selected.size})` : "" }}
        </button>
      </div>
      <ul class="list">
        <li v-for="t in visible" :key="t.id" class="row">
          <label class="pick">
            <input
              type="checkbox"
              :checked="selected.has(t.id)"
              :aria-label="`Sélectionner le témoignage de ${t.person_name}`"
              @change="toggle(t.id)"
            />
          </label>
          <div class="row-info">
            <p class="row-name">{{ t.person_name }}</p>
            <p v-if="t.person_info" class="row-meta">{{ t.person_info }}</p>
            <p class="row-meta">
              {{ t.audition.location }} · validé le {{ formatDateShort(t.verified_at) }}
            </p>
            <p class="row-content">{{ t.content }}</p>
          </div>
        </li>
      </ul>
      <button
        v-if="visible.length < testimonies.length"
        type="button"
        class="ac-btn ac-btn--outline ac-btn--sm more"
        @click="showRest"
      >
        {{
          testimonies.length - visible.length > 1
            ? `Voir les ${testimonies.length - visible.length} autres`
            : "Voir l'autre"
        }}
      </button>
    </template>
    <p v-else class="empty">Aucun témoignage en ligne validé ces 14 derniers jours</p>
  </section>
</template>

<style scoped>
.state {
  display: flex;
  justify-content: center;
  padding: 1rem;
  color: hsl(var(--primary));
}

.tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.75rem;
}

.pick {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  font-size: var(--text-ui);
  color: hsl(var(--foreground));
  cursor: pointer;
}

.pick input {
  accent-color: hsl(var(--primary));
  width: 1rem;
  height: 1rem;
}

.list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  list-style: none;
  padding: 0;
  margin: 0;
}

.row {
  display: flex;
  align-items: flex-start;
  gap: 0.85rem;
  padding: 1rem;
  border-radius: 0.6rem;
  background: hsl(var(--muted));
}

.row-info {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  unicode-bidi: isolate;
}

.row-name {
  font-weight: 600;
  color: hsl(var(--foreground));
}

.row-meta {
  font-size: var(--text-ui);
  color: hsl(var(--muted-foreground));
}

.row-content {
  font-size: var(--text-body);
  color: hsl(var(--muted-foreground));
  margin-top: 0.35rem;
  white-space: pre-line;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.more {
  margin-top: 0.75rem;
}

.empty {
  color: hsl(var(--muted-foreground));
  font-size: var(--text-body);
}
</style>
