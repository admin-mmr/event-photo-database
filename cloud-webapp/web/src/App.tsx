import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BrowserRouter, Link, Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { continueAsGuest, signInWithGoogle, signOutUser } from './lib/firebase.js';
import { useAuth } from './lib/useAuth.js';
import { useSession } from './lib/useSession.js';
import { LangToggle, useStrings } from './lib/i18n.js';
import { clearStoredName, setStoredName } from './lib/userName.js';
import { clearAllResults } from './lib/findmeCache.js';
import type { AccountScope } from './lib/accountScope.js';
import { isInAppBrowser } from './lib/inAppBrowser.js';
import { isSignInCancelled } from './lib/signInErrors.js';
import { STORAGE_LOST_EVENT, announceStorageLost, isStorageLost, lostReasonOf, type LostReason } from './lib/storageLost.js';
import { reportClientError } from './lib/reportError.js';
import { InAppBrowserWarning } from './components/InAppBrowserWarning.js';
import { Footer } from './components/Footer.js';
import { InsightFaceCredit } from './components/InsightFaceCredit.js';
import { GuestSignInPrompt } from './components/GuestSignInPrompt.js';

/** Inline brand glyph (folder + lens) — placeholder until a real logo asset. */
function BrandMark({ className = 'brand-mark' }: { className?: string }): JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.1c.4 0 .79.16 1.07.44L11 6.8h8.5A1.5 1.5 0 0 1 21 8.3v9.2A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11Z"
        fill="currentColor"
        opacity="0.18"
      />
      <path
        d="M3 8.3A1.5 1.5 0 0 1 4.5 6.8h15A1.5 1.5 0 0 1 21 8.3v9.2A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5V8.3Z"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <circle cx="12" cy="13" r="3.1" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="12" cy="13" r="1.1" fill="currentColor" />
    </svg>
  );
}

/** Hamburger (three bars) that morphs to an X when the menu is open. */
function MenuIcon({ open }: { open: boolean }): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      {open ? (
        <>
          <line x1="6" y1="6" x2="18" y2="18" />
          <line x1="18" y1="6" x2="6" y2="18" />
        </>
      ) : (
        <>
          <line x1="3" y1="6" x2="21" y2="6" />
          <line x1="3" y1="12" x2="21" y2="12" />
          <line x1="3" y1="18" x2="21" y2="18" />
        </>
      )}
    </svg>
  );
}

/**
 * A grouped nav dropdown ("Manage ▾" / "Insights ▾"). Collapses several admin
 * links under one trigger so the header stays short and the title keeps its
 * space. On desktop the panel is an absolutely-positioned card; inside the
 * mobile slide-down menu it expands inline. Closes on outside click / Escape
 * and whenever a link inside it is chosen.
 */
function NavMenu({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent): void {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div className={`nav-menu${open ? ' open' : ''}`} ref={ref}>
      <button
        type="button"
        className="nav-link nav-menu-trigger"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {label}
        <span className="nav-caret" aria-hidden="true">▾</span>
      </button>
      {/* Clicking any link inside also collapses this group. */}
      <div className="nav-menu-panel" role="menu" onClick={() => setOpen(false)}>
        {children}
      </div>
    </div>
  );
}

const STR = {
  en: {
    title: 'FindMe',
    tagline: 'Browse event photos and find yourself with Find Me.',
    nav: {
      galleries: 'Galleries',
      myData: 'My data',
      events: 'Events',
      users: 'Users',
      clubs: 'Clubs',
      feedback: 'Match feedback',
      verdicts: 'Verdict batches',
      metrics: 'Metrics',
      report: 'Report',
      uploads: 'Uploads by uploader',
      trash: 'Trash',
      audit: 'Audit',
      folders: 'Folders',
      duplicates: 'Duplicate files',
      email: 'Email settings',
      manage: 'Manage',
      insights: 'Insights',
    },
    menu: 'Menu',
    guest: 'Guest',
    signInGoogle: 'Sign in with Google',
    yourNameRequired: 'Your name (required)',
    namePlaceholder: 'e.g. Jamie Lee',
    nameHint: 'Shown to event organizers so they know who searched.',
    continue: 'Continue',
    exitGuest: 'Exit guest',
    signOut: 'Sign out',
    loading: 'Loading…',
    guestError:
      'Could not start a guest session. Ask an admin to enable Anonymous sign-in in Firebase.',
    googleError: 'Google sign-in did not finish. Allow pop-ups for this site and try again.',
    storageLost: 'Your browser lost its connection to this site’s saved data. Reload the page to continue.',
    sessionLost: 'Your sign-in on this page was lost. Reload the page to continue.',
    reload: 'Reload',
  },
  zh: {
    title: '一键找我',
    tagline: '浏览活动照片，并用人脸识别找到照片中的自己。',
    nav: {
      galleries: '相册',
      myData: '我的数据',
      events: '活动',
      users: '用户',
      clubs: '俱乐部',
      feedback: '匹配反馈',
      verdicts: '结论批次',
      metrics: '指标',
      report: '报告',
      uploads: '按上传者统计',
      trash: '回收站',
      audit: '审计',
      folders: '文件夹',
      duplicates: '重复文件',
      email: '邮件设置',
      manage: '管理',
      insights: '概览',
    },
    menu: '菜单',
    guest: '访客',
    signInGoogle: '使用 Google 登录',
    yourNameRequired: '您的姓名（必填）',
    namePlaceholder: '例如：张三',
    nameHint: '此姓名会提供给活动主办方，以便了解是谁进行了搜索。',
    continue: '继续',
    exitGuest: '退出访客',
    signOut: '退出登录',
    loading: '加载中…',
    guestError: '无法开始访客会话，请联系管理员在 Firebase 中启用匿名登录。',
    googleError: 'Google 登录未完成。请允许本网站弹出窗口后重试。',
    storageLost: '浏览器与本网站保存的数据断开了连接。请重新加载页面后继续。',
    sessionLost: '此页面的登录状态已丢失。请重新加载页面后继续。',
    reload: '重新加载',
  },
};
import { Events } from './pages/Events.js';
import { Gallery } from './pages/Gallery.js';
import { FindMe } from './pages/FindMe.js';
import { EventVideos } from './pages/EventVideos.js';
import { FeedbackAdmin } from './pages/FeedbackAdmin.js';
import { AdminVerdicts } from './pages/AdminVerdicts.js';
import { AdminUsers } from './pages/AdminUsers.js';
import { AdminClubs } from './pages/AdminClubs.js';
import { AdminEvents } from './pages/AdminEvents.js';
import { AdminLinks } from './pages/AdminLinks.js';
import { AdminAudit } from './pages/AdminAudit.js';
import { EmailPrefs } from './pages/EmailPrefs.js';
import { AdminSummary } from './pages/AdminSummary.js';
import { AdminUploadInsights } from './pages/AdminUploadInsights.js';
import { AdminManagedFolders } from './pages/AdminManagedFolders.js';
import { AdminDuplicates } from './pages/AdminDuplicates.js';
import { DeletedFiles } from './pages/DeletedFiles.js';
import { AdminMetrics } from './pages/AdminMetrics.js';
import { MyData } from './pages/MyData.js';
import { VolunteerUpload } from './pages/VolunteerUpload.js';

export function App(): JSX.Element {
  const { user, loading } = useAuth();
  const [signInError, setSignInError] = useState<string | null>(null);
  // Safari dropped its local database (storageLost.ts): only a reload helps.
  const [storageLost, setStorageLost] = useState<LostReason | null>(null);
  useEffect(() => {
    // A storage loss explains a session loss, so it wins if both arrive.
    const onLost = (e: Event): void =>
      setStorageLost((prev) => (prev === 'storage' ? prev : lostReasonOf(e)));
    window.addEventListener(STORAGE_LOST_EVENT, onLost);
    return () => window.removeEventListener(STORAGE_LOST_EVENT, onLost);
  }, []);
  const [signingIn, setSigningIn] = useState(false);
  const [inApp] = useState(() => isInAppBrowser());
  const [menuOpen, setMenuOpen] = useState(false);
  const [guestName, setGuestName] = useState('');
  const headerRef = useRef<HTMLElement>(null);
  const t = useStrings(STR);
  const isGuest = Boolean(user?.isAnonymous);
  // Control-plane role drives which menu items appear (owner / super_admin →
  // all; club_admin → the pages the API lets them open; member/guest → none).
  // owner is super_admin plus event deletion.
  const { role } = useSession(user);
  const isOwner = role === 'owner';
  const isSuperAdmin = isOwner || role === 'super_admin';
  const isAdmin = isSuperAdmin || role === 'club_admin';
  const closeMenu = (): void => setMenuOpen(false);
  const guestNameOk = guestName.trim().length > 0;

  // Sign out / exit guest: also forget the remembered searcher name and any
  // cached Find-Me matches so the next person on a shared device starts fresh.
  function signOutAndForget(): void {
    clearStoredName();
    clearAllResults();
    void signOutUser();
  }

  // Close the collapsed menu when tapping outside the header or pressing Escape.
  // Links close it via their own onClick; this covers everything else.
  useEffect(() => {
    if (!menuOpen) return;
    function onPointerDown(e: PointerEvent): void {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key === 'Escape') setMenuOpen(false);
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  async function guest(): Promise<void> {
    if (!guestNameOk) return;
    setSignInError(null);
    // Remember the name first so it's already in place when the routed pages
    // (Find Me) mount and read it — no need to ask for it again.
    setStoredName(guestName);
    try {
      await continueAsGuest();
    } catch (err) {
      // Most likely cause: Anonymous sign-in not enabled in the Firebase console.
      setSignInError(t.guestError);
      console.error('anonymous sign-in failed', err);
    }
  }

  // Closing the popup is a choice, not an error — it used to surface as an
  // unhandled rejection that tripped the ERROR alert. A real failure (popup
  // blocked, network) is shown and reported. The button is disabled while the
  // popup is open: a second click is what makes Firebase cancel the first
  // (`cancelled-popup-request`, and once an internal assertion).
  async function google(): Promise<void> {
    if (signingIn) return;
    setSignInError(null);
    setSigningIn(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      if (isStorageLost(err)) {
        announceStorageLost();
      } else if (!isSignInCancelled(err)) {
        setSignInError(t.googleError);
        reportClientError('client_error', `Google sign-in failed: ${err instanceof Error ? err.message : String(err)}`, {
          context: { code: (err as { code?: unknown } | null)?.code },
        });
      }
    } finally {
      setSigningIn(false);
    }
  }

  // App chrome + auth gate, applied to every signed-in page via <Outlet/>. The
  // public volunteer upload route sits OUTSIDE this layout so it renders with
  // no header and no sign-in requirement.
  const layout = (
    <main className="page">
      <header className="app-header" ref={headerRef}>
        <Link to="/" className="app-title" onClick={closeMenu}>
          <BrandMark />
          <h1>{t.title}</h1>
        </Link>
        <div className="header-controls">
          <LangToggle />
          {user && (
            <button
              type="button"
              className="nav-toggle"
              aria-label={t.menu}
              aria-expanded={menuOpen}
              aria-controls="app-nav"
              onClick={() => setMenuOpen((o) => !o)}
            >
              <MenuIcon open={menuOpen} />
            </button>
          )}
        </div>
        {user && (
          <nav id="app-nav" className={`app-nav${menuOpen ? ' open' : ''}`}>
            {/* Everyone: the galleries dashboard (home) + their own data. */}
            <Link to="/" className="nav-link" onClick={closeMenu}>
              {t.nav.galleries}
            </Link>
            <Link to="/me/data" className="nav-link" onClick={closeMenu}>
              {t.nav.myData}
            </Link>

            {/* Any admin (super_admin or club_admin): operational pages grouped
                under "Manage". "Events" here means event configuration. */}
            {isAdmin && (
              <>
                <span className="nav-sep" aria-hidden="true" />
                <NavMenu label={t.nav.manage}>
                  <Link to="/admin/events" className="nav-link" onClick={closeMenu}>
                    {t.nav.events}
                  </Link>
                  <Link to="/admin/users" className="nav-link" onClick={closeMenu}>
                    {t.nav.users}
                  </Link>
                  <Link to="/admin/clubs" className="nav-link" onClick={closeMenu}>
                    {t.nav.clubs}
                  </Link>
                  <Link to="/admin/folders" className="nav-link" onClick={closeMenu}>
                    {t.nav.folders}
                  </Link>
                  <Link to="/admin/duplicates" className="nav-link" onClick={closeMenu}>
                    {t.nav.duplicates}
                  </Link>
                  <Link to="/admin/deleted" className="nav-link" onClick={closeMenu}>
                    {t.nav.trash}
                  </Link>
                  <Link to="/me/email" className="nav-link" onClick={closeMenu}>
                    {t.nav.email}
                  </Link>
                </NavMenu>

                {/* Read-only oversight grouped under "Insights": Report + Uploads for any
                    admin; Metrics / Feedback / Audit for super_admins only. */}
                <NavMenu label={t.nav.insights}>
                  <Link to="/admin/summary" className="nav-link" onClick={closeMenu}>
                    {t.nav.report}
                  </Link>
                  <Link to="/admin/uploads" className="nav-link" onClick={closeMenu}>
                    {t.nav.uploads}
                  </Link>
                  {isSuperAdmin && (
                    <>
                      <Link to="/admin/metrics" className="nav-link" onClick={closeMenu}>
                        {t.nav.metrics}
                      </Link>
                      <Link to="/admin/feedback" className="nav-link" onClick={closeMenu}>
                        {t.nav.feedback}
                      </Link>
                      <Link to="/admin/verdicts" className="nav-link" onClick={closeMenu}>
                        {t.nav.verdicts}
                      </Link>
                      <Link to="/admin/audit" className="nav-link" onClick={closeMenu}>
                        {t.nav.audit}
                      </Link>
                    </>
                  )}
                </NavMenu>
              </>
            )}

            <span className="nav-sep" aria-hidden="true" />
            {isGuest ? (
              <>
                <span className="muted">{t.guest}</span>
                {/* In an in-app webview the button could only fail ("allow
                    pop-ups", which they can't); the page-top warning says
                    what works instead. */}
                {!inApp && (
                  <button className="btn btn-light btn-sm" onClick={() => void google()} disabled={signingIn}>
                    {t.signInGoogle}
                  </button>
                )}
                {signInError && <span className="error-text">{signInError}</span>}
              </>
            ) : (
              <span className="muted">{user.email}</span>
            )}
            <button className="btn btn-light btn-sm" onClick={signOutAndForget}>
              {isGuest ? t.exitGuest : t.signOut}
            </button>
          </nav>
        )}
      </header>

      {storageLost && (
        <div className="storage-lost" role="alert">
          <span>{storageLost === 'session' ? t.sessionLost : t.storageLost}</span>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => window.location.reload()}>
            {t.reload}
          </button>
        </div>
      )}

      {/* WeChat & other in-app webviews: Google OAuth 403s here. The same
          bilingual "open in Safari / Chrome" steps sit at the top of EVERY page
          (sign-in screen, gallery, Find Me, …) — a guest who taps a sub-page
          link inside WeChat must never land somewhere without them. */}
      {inApp && <InAppBrowserWarning />}

      {loading ? (
        <p className="muted">{t.loading}</p>
      ) : user ? (
        <>
          {/* Keyed by uid: an account switch in this tab remounts the page
              rather than leaving the last person's state on it (accountScope.ts). */}
          <Outlet key={user.uid} context={{ uid: user.uid } satisfies AccountScope} />
          {/* Bot-check fallback: a blocked guest gets "sign in to continue". */}
          <GuestSignInPrompt isGuest={isGuest} />
        </>
      ) : (
        <div className="signin-screen">
          <div className="signin-card">
            <BrandMark className="brand-mark brand-mark-lg" />
            <h2>{t.title}</h2>
            <p className="muted">{t.tagline}</p>
            {/* The public landing page is where every attendee meets Find Me, so
                the InsightFace credit (buffalo_l fee waiver) sits in the card,
                not only in the footer. */}
            <p className="signin-credit">
              <InsightFaceCredit />
            </p>

            {/* Name is captured once here and remembered for the session, so
                Find Me never has to ask for it again. */}
            <form
              className="signin-name"
              onSubmit={(e) => {
                e.preventDefault();
                void guest();
              }}
            >
              <label htmlFor="guest-name">{t.yourNameRequired}</label>
              <input
                id="guest-name"
                type="text"
                value={guestName}
                onChange={(e) => setGuestName(e.target.value)}
                placeholder={t.namePlaceholder}
                maxLength={120}
                autoComplete="name"
                required
                aria-required="true"
              />
              <span className="field-hint muted">{t.nameHint}</span>
              <button className="btn btn-primary" type="submit" disabled={!guestNameOk}>
                {t.continue}
              </button>
            </form>
            {!inApp && (
              <button className="btn btn-light btn-google" onClick={() => void google()} disabled={signingIn}>
                {t.signInGoogle}
              </button>
            )}
            {signInError && <p className="error-text">{signInError}</p>}
          </div>
        </div>
      )}

      <Footer />
    </main>
  );

  return (
    <BrowserRouter>
      <Routes>
        {/* Public, link-token-gated volunteer upload — no sign-in, no app
            chrome. Validated server-side against the Upload_Links sheet. */}
        <Route path="/upload/:token" element={<VolunteerUpload />} />
        <Route element={layout}>
          <Route path="/" element={<Events isGuest={isGuest} />} />
          <Route path="/events/:eventId" element={<Gallery />} />
          <Route path="/events/:eventId/findme" element={<FindMe />} />
          <Route path="/events/:eventId/videos" element={<EventVideos />} />
          {/* Admin-only: guests have no admin email, so bounce them home
              instead of rendering an empty page the API would 403 anyway. */}
          <Route
            path="/admin/feedback"
            element={isGuest ? <Navigate to="/" replace /> : <FeedbackAdmin />}
          />
          <Route
            path="/admin/verdicts"
            element={isGuest ? <Navigate to="/" replace /> : <AdminVerdicts />}
          />
          <Route path="/admin/users" element={isGuest ? <Navigate to="/" replace /> : <AdminUsers />} />
          <Route path="/admin/clubs" element={isGuest ? <Navigate to="/" replace /> : <AdminClubs />} />
          <Route
            path="/admin/events"
            element={isGuest ? <Navigate to="/" replace /> : <AdminEvents canDelete={isOwner} />}
          />
          <Route
            path="/admin/events/:eventId/links"
            element={isGuest ? <Navigate to="/" replace /> : <AdminLinks />}
          />
          <Route path="/admin/audit" element={isGuest ? <Navigate to="/" replace /> : <AdminAudit />} />
          <Route path="/admin/metrics" element={isGuest ? <Navigate to="/" replace /> : <AdminMetrics />} />
          <Route path="/admin/summary" element={isGuest ? <Navigate to="/" replace /> : <AdminSummary />} />
          <Route path="/admin/uploads" element={isGuest ? <Navigate to="/" replace /> : <AdminUploadInsights />} />
          <Route path="/admin/deleted" element={isGuest ? <Navigate to="/" replace /> : <DeletedFiles />} />
          <Route path="/admin/folders" element={isGuest ? <Navigate to="/" replace /> : <AdminManagedFolders />} />
          <Route path="/admin/duplicates" element={isGuest ? <Navigate to="/" replace /> : <AdminDuplicates />} />
          <Route path="/me/email" element={isGuest ? <Navigate to="/" replace /> : <EmailPrefs />} />
          <Route path="/me/data" element={<MyData />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
