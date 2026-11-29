<script setup lang="ts">
import { ref } from "vue";
import type { PendingRegistration, RegistrationDecision } from "@ac/shared";
import { api, ApiError } from "@/shared/api/client";
import { useToast } from "@/shared/ui/toast/useToast";
import { usePendingRegistrations } from "./usePendingRegistrations";
import { signInMethods, signsInWithPassword } from "./signInMethods";
import { formatDateShort } from "@/shared/format/dates";

const emit = defineEmits<{
  approved: [];
}>();

const { toast } = useToast();
// Shared with the page, which shows a dot on the "Administrateurs" button
// while this list is not empty.
const { registrations, loading, failed, refresh, remove } = usePendingRegistrations();
const processingUserId = ref<string | null>(null);

/** What the toast adds when the person could not be told by email. */
function unsentEmail(action: "approve" | "decline", reg: PendingRegistration): string {
  const hint =
    action === "approve" && signsInWithPassword(reg.providers)
      ? " Elle choisira son mot de passe avec « Mot de passe oublié »."
      : "";
  return ` L'email n'a pas pu être envoyé : prévenez la personne vous-même.${hint}`;
}

// The address names the person: the name is what they typed themselves.
async function handle(action: "approve" | "decline", reg: PendingRegistration) {
  if (
    action === "decline" &&
    !confirm(`Êtes-vous sûr de vouloir refuser l'inscription de ${reg.email} ?`)
  ) {
    return;
  }

  processingUserId.value = reg.user_id;
  try {
    // Only the decision: the server reads the account itself.
    const result = await api.post<RegistrationDecision>(`/api/admin/registrations/${reg.user_id}`, {
      action,
    });
    const done =
      action === "approve"
        ? `${reg.email} a été ajouté(e) comme administrateur.`
        : `L'inscription de ${reg.email} a été refusée.`;
    toast({
      title: action === "approve" ? "Inscription acceptée" : "Inscription refusée",
      description: result.emailSent ? done : done + unsentEmail(action, reg),
    });
    remove(reg.user_id);
    await refresh();
    if (action === "approve") emit("approved");
  } catch (e) {
    toast({
      title: "Erreur",
      description: e instanceof ApiError ? e.message : "Une erreur est survenue",
      variant: "destructive",
    });
    // The account changed since the list was read (gone, confirmed, given a role).
    if (e instanceof ApiError && e.status === 409) await refresh();
  } finally {
    processingUserId.value = null;
  }
}
</script>

<template>
  <section class="admin-card">
    <h2 class="admin-card-title">Inscriptions en attente</h2>
    <p class="admin-card-desc">Validez ou refusez les nouvelles inscriptions</p>

    <div v-if="loading" class="state">
      <span class="spinner" aria-label="Chargement"></span>
    </div>
    <p v-else-if="failed" class="empty">Impossible de charger les inscriptions en attente.</p>
    <div v-else-if="registrations.length > 0" class="list">
      <div v-for="reg in registrations" :key="reg.user_id" class="row">
        <div class="row-info">
          <p class="row-email">{{ reg.email }}</p>
          <p class="row-meta">
            Inscrit le {{ formatDateShort(reg.created_at) }} · adresse confirmée le
            {{ formatDateShort(reg.email_confirmed_at) }}
          </p>
          <p class="row-meta">Connexion : {{ signInMethods(reg.providers) }}</p>
          <div class="declared">
            <p class="declared-label">Nom et présentation déclarés par la personne</p>
            <p class="row-name">{{ reg.username || "Sans nom" }}</p>
            <p v-if="reg.bio" class="row-bio">{{ reg.bio }}</p>
          </div>
        </div>
        <div class="row-actions">
          <button
            type="button"
            class="ac-btn ac-btn--success ac-btn--sm"
            :disabled="processingUserId === reg.user_id"
            @click="handle('approve', reg)"
          >
            <span v-if="processingUserId === reg.user_id" class="spinner"></span>
            Accepter
          </button>
          <button
            type="button"
            class="ac-btn ac-btn--danger ac-btn--sm"
            :disabled="processingUserId === reg.user_id"
            @click="handle('decline', reg)"
          >
            <span v-if="processingUserId === reg.user_id" class="spinner"></span>
            Refuser
          </button>
        </div>
      </div>
    </div>
    <p v-else class="empty">Aucune inscription en attente</p>
  </section>
</template>

<style scoped>
.state {
  display: flex;
  justify-content: center;
  padding: 1rem;
  color: hsl(var(--primary));
}

.list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem;
  border-radius: 0.6rem;
  background: hsl(var(--muted));
}

.row-info {
  flex: 1;
  min-width: 0;
}

.row-email {
  font-weight: 600;
  color: hsl(var(--foreground));
  overflow-wrap: anywhere;
}

.row-meta {
  font-size: var(--text-caption);
  color: hsl(var(--muted-foreground));
  margin-top: 0.25rem;
}

.declared {
  margin-top: 0.6rem;
  padding-left: 0.6rem;
  border-left: 2px solid hsl(var(--border));
}

.declared-label {
  font-size: var(--text-caption);
  color: hsl(var(--muted-foreground));
}

.row-name {
  font-size: var(--text-ui);
  color: hsl(var(--foreground));
  overflow-wrap: anywhere;
}

.row-bio {
  font-size: var(--text-ui);
  color: hsl(var(--muted-foreground));
  margin-top: 0.25rem;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.row-actions {
  display: flex;
  gap: 0.5rem;
  flex-shrink: 0;
}

.empty {
  color: hsl(var(--muted-foreground));
  font-size: var(--text-body);
}

@media (max-width: 560px) {
  .row {
    flex-direction: column;
  }
}
</style>
