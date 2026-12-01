import { describe, it, expect } from 'vitest';
import { detectSkillRequiredTools, missingSkillTools } from '../profile-skill-tools.js';
import { getRetrouverDecisionTemplate } from '../routes/__tests__/fixtures/retrouver-decision-skill.js';

describe('detectSkillRequiredTools', () => {
  it('finds the tools named by the former « Retrouver une décision » model', () => {
    expect(detectSkillRequiredTools(getRetrouverDecisionTemplate())).toEqual([
      'rag_search',
      'rag_get_document',
    ]);
  });

  it('matches whole tool names only, in catalog order, from description and instructions', () => {
    expect(
      detectSkillRequiredTools({
        description: 'Ajoute avec rag_append_note.',
        instructions: 'Pas my_rag_search ni rag_searchx, mais `rag_list_sources`.',
      }),
    ).toEqual(['rag_list_sources', 'rag_append_note']);
    expect(detectSkillRequiredTools({ description: '', instructions: 'Aucun outil.' })).toEqual([]);
  });
});

describe('missingSkillTools', () => {
  it('keeps the required tools absent from the available ones', () => {
    expect(missingSkillTools(['rag_search', 'rag_write_document'], ['rag_search'])).toEqual([
      'rag_write_document',
    ]);
  });
});
