// Araştırma soruları: durum, iddia bağı ve şablon.
import { escapeHtml } from "../lib/html.js";
import { api, attempt } from "../lib/ipc.js";
import { applyQuestionState, state, subscribe } from "../store.js";

const els = Object.fromEntries(
  [
    "questionsList",
    "questionCount",
    "btnSeedQuestions",
    "btnQuestionAdd",
    "questionAddInput",
  ].map((id) => [id, document.getElementById(id)]),
);

const QUESTION_STATUS_LABELS = {
  open: "Açık",
  answered: "Cevaplandı",
  blocked: "Engellendi",
};

function renderQuestions() {
  if (!els.questionsList) return;
  const questions = state.questions;
  if (els.questionCount) els.questionCount.textContent = String(questions.length);

  if (questions.length === 0) {
    els.questionsList.innerHTML = `<div class="empty-note">Henüz soru yok. “Şablon (10)” ile oyun-bağımsız araştırma sorularını ekle.</div>`;
    return;
  }

  const statusOptions = (current) =>
    Object.entries(QUESTION_STATUS_LABELS)
      .map(([key, label]) => `<option value="${key}" ${current === key ? "selected" : ""}>${label}</option>`)
      .join("");

  els.questionsList.innerHTML = questions
    .map((question) => {
      const status = QUESTION_STATUS_LABELS[question.status] || question.status || "Açık";
      const linkedClaim = state.claims.find((claim) => claim.id === question.claimId);
      const claimNote = linkedClaim
        ? `<div class="question-claim">Bağlı iddia: ${escapeHtml(linkedClaim.statement.slice(0, 120))}</div>`
        : "";
      return `
        <article class="question-item status-${escapeHtml(question.status || "open")}">
          <div class="question-head">
            <span class="question-position">#${escapeHtml(String(question.position))}</span>
            <span class="question-status status-${escapeHtml(question.status || "open")}">${escapeHtml(status)}</span>
          </div>
          <div class="question-text">${escapeHtml(question.text)}</div>
          <div class="question-controls">
            <select class="select-input question-select" data-question-status="${escapeHtml(question.id)}" aria-label="Soru durumu">${statusOptions(
              question.status,
            )}</select>
            <select class="select-input question-select" data-question-claim="${escapeHtml(question.id)}" aria-label="İddiaya bağla">
              <option value="">İddiaya bağlama</option>
              ${state.claims
                .map(
                  (claim) =>
                    `<option value="${escapeHtml(claim.id)}" ${question.claimId === claim.id ? "selected" : ""}>${escapeHtml(
                      claim.statement.slice(0, 60),
                    )}</option>`,
                )
                .join("")}
            </select>
            <button class="btn btn-ghost btn-xs" type="button" data-question-delete="${escapeHtml(question.id)}">Sil</button>
          </div>
          ${claimNote}
        </article>`;
    })
    .join("");
}

export function initQuestionsTab() {
  subscribe("questions", renderQuestions);
  subscribe("claims", renderQuestions);

  if (els.btnSeedQuestions) {
    els.btnSeedQuestions.addEventListener("click", async () => {
      if (state.questions.length > 0) {
        const ok = window.confirm("Soru listesi yenilenecek; mevcut soruların durum ve iddia bağları silinir. Devam edilsin mi?");
        if (!ok) return;
      }
      await attempt(async () => {
        const res = await api.seedQuestions();
        if (res?.ok) applyQuestionState(res.questionState);
        else alert(res?.error || "Şablon eklenemedi.");
      });
    });
  }

  if (els.btnQuestionAdd) {
    els.btnQuestionAdd.addEventListener("click", async () => {
      const text = (els.questionAddInput?.value || "").trim();
      if (!text) return;
      await attempt(async () => {
        const res = await api.addQuestion({ text });
        if (res?.ok) {
          applyQuestionState(res.questionState);
          els.questionAddInput.value = "";
        } else {
          alert(res?.error || "Soru eklenemedi.");
        }
      });
    });
  }

  if (els.questionsList) {
    els.questionsList.addEventListener("change", async (event) => {
      const statusSelect = event.target.closest("[data-question-status]");
      if (statusSelect) {
        await attempt(async () => {
          const res = await api.setQuestionStatus({ id: statusSelect.dataset.questionStatus, status: statusSelect.value });
          if (res?.ok) applyQuestionState(res.questionState);
        });
        return;
      }
      const claimSelect = event.target.closest("[data-question-claim]");
      if (claimSelect) {
        const id = claimSelect.dataset.questionClaim;
        const claimId = claimSelect.value || null;
        const question = state.questions.find((q) => q.id === id);
        await attempt(async () => {
          const res = await api.setQuestionStatus({
            id,
            status: claimId ? "answered" : question?.status || "open",
            claimId,
          });
          if (res?.ok) applyQuestionState(res.questionState);
        });
      }
    });

    els.questionsList.addEventListener("click", async (event) => {
      const button = event.target.closest("[data-question-delete]");
      if (!button) return;
      await attempt(async () => {
        const res = await api.deleteQuestion({ id: button.dataset.questionDelete });
        if (res?.ok) applyQuestionState(res.questionState);
        else alert(res?.error || "Soru silinemedi.");
      });
    });
  }
}
