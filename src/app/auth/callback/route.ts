import { NextResponse } from 'next/server';
import type { EmailOtpType } from '@supabase/supabase-js';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { RECOVERY_COOKIE, RESET_PATH } from '@/lib/supabase/recovery-cookie';

/**
 * يستبدل رمز الاستعادة (code أو token_hash) بجلسة ثم يوجّه لصفحة كلمة المرور الجديدة.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = url.origin;
  const next = url.searchParams.get('next') ?? '/login/reset-password';
  // a path in this app only: "//host" and "/\\host" are other sites to a browser
  const safeNext = /^\/(?![\/\\])/.test(next) ? next : '/login/reset-password';
  // the reset page accepts a session only when it was just created from an emailed link: a short-lived
  // cookie that only this route sets (a query flag could simply be typed into the address bar)
  const landed = () => {
    const res = NextResponse.redirect(`${origin}${safeNext}`);
    if (safeNext.startsWith(RESET_PATH)) {
      res.cookies.set(RECOVERY_COOKIE, String(Date.now()), {
        path: RESET_PATH,
        maxAge: 15 * 60,
        sameSite: 'lax',
        secure: url.protocol === 'https:',
      });
    }
    return res;
  };

  const code = url.searchParams.get('code');
  const token_hash = url.searchParams.get('token_hash');
  // Only the two emailed links this app sends: a password reset and a staff invitation. Any other type
  // (signup, magic link, email change) would let a link carrying someone else's token sign this browser
  // into that other account (login CSRF), so it is refused before it reaches the auth service.
  const rawType = url.searchParams.get('type');
  const type: EmailOtpType | null = rawType === 'recovery' || rawType === 'invite' ? rawType : null;
  if (url.searchParams.get('token_hash') && rawType && !type) {
    return NextResponse.redirect(`${origin}/login/reset-password?error=unsupported_link`);
  }

  const supabase = await createSupabaseServerClient();

  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      return landed();
    }
    console.error('auth callback code:', error.message);
    return NextResponse.redirect(
      `${origin}/login/reset-password?error=${encodeURIComponent(error.message)}`,
    );
  }

  if (token_hash && type) {
    const { error } = await supabase.auth.verifyOtp({ token_hash, type });
    if (!error) {
      return landed();
    }
    console.error('auth callback otp:', error.message);
    return NextResponse.redirect(
      `${origin}/login/reset-password?error=${encodeURIComponent(error.message)}`,
    );
  }

  // لا code ولا token_hash — قد يكون الرابط hash-only؛ وجّه للصفحة لتفعيله في المتصفح
  if (url.searchParams.get('error')) {
    return NextResponse.redirect(`${origin}/login/reset-password${url.search}`);
  }

  return NextResponse.redirect(`${origin}/login/reset-password?error=missing_token`);
}
