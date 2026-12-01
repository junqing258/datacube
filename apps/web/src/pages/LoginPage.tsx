import { useQuery } from '@tanstack/react-query';
import { Eye, EyeOff } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { apiMessage } from '../services/api';
import { getDemoLogin, login, type SessionPayload } from '../services/auth';

export function LoginPage({ onLogin }: { onLogin: (session: SessionPayload) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const passwordToggleLabel = passwordVisible ? '隐藏密码' : '显示密码';
  const { data: demoLogin } = useQuery({
    queryKey: ['demo-login'],
    queryFn: getDemoLogin,
    retry: false,
  });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get('email') ?? '').trim();
    const password = String(fields.get('password') ?? '');
    setBusy(true);
    setError('');
    try {
      onLogin(await login(email, password));
    } catch (failure) {
      setError(apiMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-screen place-items-center bg-canvas px-4">
      <section className="w-full max-w-[400px] bg-surface-warm p-[clamp(24px,5vw,40px)]">
        <span className="dc-logo" aria-hidden="true">
          <span className="dc-logo-mark" />
        </span>
        <h1 className="mt-6 font-display text-3xl font-normal leading-tight">登录 DataCube</h1>
        <p className="mt-2 text-sm text-muted">
          {demoLogin ? '已填入演示账号，点击登录查看示例看板。' : '使用平台账号查看经营看板。'}
        </p>
        <form className="mt-6 grid gap-4" onSubmit={submit}>
          <label className="dc-field">
            邮箱
            <input
              className="dc-control"
              type="email"
              name="email"
              defaultValue={demoLogin?.email}
              autoComplete="username"
              required
              placeholder="运营账号邮箱"
            />
          </label>
          <div className="dc-field">
            <label htmlFor="login-password">密码</label>
            <div className="relative">
              <input
                id="login-password"
                className="dc-control w-full pr-12"
                type={passwordVisible ? 'text' : 'password'}
                name="password"
                defaultValue={demoLogin?.password}
                autoComplete="current-password"
                autoCapitalize="none"
                spellCheck={false}
                required
              />
              <button
                type="button"
                className="absolute inset-y-0 right-0 grid w-11 place-items-center rounded-input text-muted hover:text-ink focus-visible:outline focus-visible:-outline-offset-2"
                aria-label={passwordToggleLabel}
                title={passwordToggleLabel}
                onClick={() => setPasswordVisible((visible) => !visible)}
              >
                {passwordVisible ? (
                  <EyeOff className="size-5" aria-hidden="true" />
                ) : (
                  <Eye className="size-5" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
          <button className="dc-btn dc-btn-primary justify-self-start" disabled={busy}>
            {busy ? '登录中…' : '登录'}
          </button>
          {error && (
            <p role="alert" className="text-sm text-down">
              {error}
            </p>
          )}
        </form>
      </section>
    </main>
  );
}
