/**
 * Test fixture: the former built-in « Retrouver une décision » skill model.
 * Calame no longer ships it, but databases may still hold skills created from
 * it (origin `template`); tests use it to keep those skills covered.
 * The skill is a method only: it grants no right, and every document it leads
 * to is reached through the profile's own `rag_search` / `rag_get_document`.
 */
import { parseSkillMarkdown, type SkillContent } from '../../../profile-skills.js';

export const RETROUVER_DECISION_SKILL_NAME = 'retrouver-decision';

export const RETROUVER_DECISION_SKILL_DESCRIPTION =
  'Retrouver une décision dans les documents autorisés du profil et la sourcer (rag_search puis rag_get_document, vérification du statut et de la date, citations exactes).';

export const RETROUVER_DECISION_SKILL_MD = [
  '---',
  `name: ${RETROUVER_DECISION_SKILL_NAME}`,
  `description: ${RETROUVER_DECISION_SKILL_DESCRIPTION}`,
  '---',
  '',
  '# Retrouver une décision et la sourcer',
  '',
  'Ce skill décrit une méthode. Il ne donne aucun droit : il ne permet de lire que',
  'ce que les outils `rag_search` et `rag_get_document` de la connexion renvoient',
  'déjà pour ce profil (sources, dossiers et masquage inchangés). Si un outil est',
  'absent ou refuse un document, ne cherche pas de contournement : signale-le.',
  '',
  '## Démarche',
  '',
  '1. **Chercher** avec `rag_search` : reformule la question en quelques mots-clés',
  '   (sujet, projet, « décision », « ADR », « proposition »). Relance avec des',
  '   synonymes si les premiers résultats sont pauvres.',
  '2. **Ouvrir** chaque note candidate avec `rag_get_document` (son `documentId`).',
  '   Un extrait de recherche ne suffit jamais à conclure.',
  '3. **Vérifier** dans le texte complet :',
  '   - le contenu exact de la décision ;',
  '   - sa date (date de décision, pas seulement date de la note) ;',
  '   - son statut : **actée**, **proposée** (non tranchée) ou **remplacée**',
  '     (par quelle décision, à quelle date).',
  '4. **Citer** pour chaque affirmation la source (`sourceName`), le chemin de la',
  '   note (`folder/fileName` renvoyés par `rag_search`) et le passage probant,',
  '   recopié mot pour mot entre guillemets depuis le texte de `rag_get_document`.',
  '5. **Répondre** en distinguant :',
  '   - la décision actée en vigueur (la plus récente non remplacée) ;',
  '   - les décisions remplacées, avec ce qui les remplace ;',
  '   - les propositions non actées.',
  '',
  '## Signaler plutôt que deviner',
  '',
  '- **Contradiction** : deux notes actées incompatibles sans lien de remplacement,',
  '  ou des dates incohérentes. Cite les deux passages et ne tranche pas.',
  '- **Preuve insuffisante** : aucune note n’indique explicitement une décision',
  '  actée, la date manque, ou seule une proposition existe. Dis-le clairement.',
  '- **Accès limité** : un document refusé ou hors périmètre n’est pas une preuve ;',
  '  mentionne seulement que la réponse se limite aux documents accessibles.',
  '- Un passage masqué (`[EMAIL]`, etc.) reste masqué dans la réponse.',
  '',
  '## Format de réponse',
  '',
  '- **Décision en vigueur** : … (actée le AAAA-MM-JJ) — `chemin/note.md` :',
  '  « passage exact ».',
  '- **Historique** : décision remplacée … — `chemin` : « passage » ;',
  '  proposition … — `chemin` : « passage ».',
  '- **Réserves** : contradictions, preuves manquantes ou périmètre limité.',
  '',
].join('\n');

/** Content of the former model, as it was saved as a draft (origin `template`). */
export function getRetrouverDecisionTemplate(): SkillContent {
  const res = parseSkillMarkdown(RETROUVER_DECISION_SKILL_MD);
  if (!res.ok) throw new Error('The skill fixture is invalid');
  return res.value;
}
