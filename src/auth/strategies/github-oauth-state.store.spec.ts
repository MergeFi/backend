import { DEFAULT_OAUTH_STATE_COOKIE_PATH, GithubOAuthStateStore, OAUTH_STATE_COOKIE } from './github-oauth-state.store';

describe('GithubOAuthStateStore (#962)', () => {
  it('stores OAuth state cookie scoped to /auth/github/ with httpOnly and secure flags', () => {
    const store = new GithubOAuthStateStore(true);
    const cookieMock = jest.fn();
    const callback = jest.fn();

    store.store({ res: { cookie: cookieMock } } as any, callback);

    expect(cookieMock).toHaveBeenCalledWith(
      OAUTH_STATE_COOKIE,
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: DEFAULT_OAUTH_STATE_COOKIE_PATH,
      }),
    );
    expect(DEFAULT_OAUTH_STATE_COOKIE_PATH).toBe('/auth/github/');
  });
});
