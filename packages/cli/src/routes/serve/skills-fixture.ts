/**
 * Static fixture served by the SEP-2640 skills prototype as
 * `skill://recherche-vault/SKILL.md`. Fictitious data only.
 *
 * Embedded as a constant (not a `.md` file next to the code) so that `tsc` and
 * the server bundle ship it: nothing is read from the filesystem at runtime.
 */
export const RECHERCHE_VAULT_SKILL_MD = [
  '---',
  'name: recherche-vault',
  'description: Exemple fictif de méthode de recherche documentaire. Prototype SEP-2640 statique, sans accès à un vault réel.',
  '---',
  '',
  '# Recherche dans un vault (exemple fictif)',
  '',
  'Ce skill est une fixture de démonstration. Il ne donne accès à aucun vault,',
  'aucune source ni aucun document : son nom est une simple étiquette.',
  '',
  '## Démarche suggérée',
  '',
  '1. Reformuler la question en deux ou trois mots-clés.',
  '2. Lancer une recherche avec les outils déjà autorisés sur le profil.',
  '3. Citer le titre et le chemin de chaque note utilisée.',
  '',
  '## Exemple (données fictives)',
  '',
  '- Question : « Quel est le délai de livraison du projet Atlas ? »',
  '- Mots-clés : `atlas`, `livraison`, `délai`',
  '- Réponse attendue : « D’après la note fictive `projets/atlas.md`, 12 semaines. »',
  '',
].join('\n');
