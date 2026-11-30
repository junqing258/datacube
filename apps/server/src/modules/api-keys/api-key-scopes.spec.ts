import { sortScopes, scopeDependenciesMissing } from './api-key-scopes';

describe('API key scopes', () => {
  it('keeps a stable challenge order', () => {
    expect(sortScopes(['chart:execute', 'chart:read', 'dataset:read'])).toEqual([
      'dataset:read',
      'chart:read',
      'chart:execute',
    ]);
  });

  it('requires chart:read whenever chart:archive is granted', () => {
    expect(scopeDependenciesMissing(['chart:archive'])).toEqual(['chart:read']);
    expect(scopeDependenciesMissing(['chart:archive', 'chart:read'])).toEqual([]);
    expect(scopeDependenciesMissing(['chart:create'])).toEqual([]);
  });
});
