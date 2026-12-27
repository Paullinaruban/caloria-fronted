/* ===================== Caloria — premium platform app ===================== */
(function () {
  "use strict";

  const API = window.CALORIA_API || `http://${location.hostname || "localhost"}:8787`;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const TOKEN_KEY = "caloria.token";

  let token = localStorage.getItem(TOKEN_KEY) || null;
  let user = null;
  let cfg = { price_monthly: "$19.99", price_yearly: "$99",
              price_monthly_compare: "$25",
              price_monthly_usd: 19.99, price_yearly_usd: 99,
              price_monthly_compare_usd: 25, trial_days: 3,
              stripe_configured: false, images_enabled: false };
  let billingInterval = "monthly";

  /* ---------- api ---------- */
  async function api(path, { method = "GET", body, auth = true } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (auth && token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(API + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) {
      const err = new Error(data.error || `Error ${res.status}`);
      err.status = res.status; err.data = data;
      throw err;
    }
    return data;
  }

  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg; t.classList.add("show");
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), 2600);
  }

  /* ===================== boot ===================== */
  async function boot() {
    try {
      try { cfg = await api("/api/config", { auth: false }); } catch (_) {}
      // Native only: configure RevenueCat with the public SDK key from /api/config.
      try { if (window.CaloriaIAP) await window.CaloriaIAP.configure(cfg); } catch (_) {}
      initCurrency();
      applyPricing();
      loadSocialProof();
      if (token) {
        try {
          user = (await api("/api/me")).user;
          // Tie IAP purchases to this Caloria account (same id everywhere).
          try { if (window.CaloriaIAP && user) await window.CaloriaIAP.identify(user.id); } catch (_) {}
        } catch (_) {
          // bad/expired token (e.g. server reset) — drop it and show the landing
          token = null; user = null; localStorage.removeItem(TOKEN_KEY);
        }
      }
      route();
      updateVerifyBanner();
      // Guard the auth-link step so a malformed verify/reset URL can never stop
      // the popup (and everything after) from initializing.
      try { await handleAuthLinks(); } catch (_) {}
      try { ecInit(); } catch (_) {}   // 3-second email-capture popup (new visitors only)
      // Winter Arc seasonal layer — additive, fully gated by its own flag and by
      // the premium /api/winterarc endpoint. Hands it a small bridge rather than
      // exposing app internals. Safe no-op when the script or user isn't present.
      try {
        if (window.CaloriaWinter && token && user) {
          window.CaloriaWinter.boot({
            api: api, toast: toast, showView: showView,
            getUser: function () { return user; },
            flags: (cfg && cfg.winter_arc) || {},
          });
        }
      } catch (_) {}
    } catch (err) {
      console.error("Caloria boot failed:", err);
      revealLanding();
    }
    ensureVisible();
  }

  // Safety nets — the app must never render a blank page.
  function revealLanding() {
    $("#app").classList.add("hidden");
    $("#site").classList.remove("hidden");
  }
  function ensureVisible() {
    const appShown = !$("#app").classList.contains("hidden");
    const siteShown = !$("#site").classList.contains("hidden");
    const hasActiveView = !!document.querySelector(".view.active");
    // If the app shell is up but no view is active, or nothing is showing at
    // all, fall back to a safe state rather than a white screen.
    if (siteShown) return;
    if (!appShown) return revealLanding();
    if (user && !hasAccess()) return showGate();   // gated users stay on the paywall
    if (!hasActiveView) showView(user && user.targets ? "dashboard" : user ? "onboard" : "dashboard");
  }
  window.addEventListener("error", function (e) {
    console.error("Caloria runtime error:", e.message);
    ensureVisible();
  });

  // Caloria is subscription-only: access requires an ACTIVE paid plan.
  // (The backend reports plan === "premium" for active/trialing/past_due
  //  subscribers, and for admin / dev-unlimited accounts.)
  function hasAccess() { return !!(user && user.plan === "premium"); }

  function updatePlanChip() {
    const chip = $("#planChip"); if (!chip) return;
    // Never show a "Free" badge — either the active tier or nothing.
    if (hasAccess()) { chip.textContent = "Premium ✨"; chip.classList.add("premium"); chip.classList.remove("hidden"); }
    else { chip.classList.add("hidden"); }
    // Founding Member badge — permanent, shown on every in-app screen.
    const fc = $("#founderChip");
    if (fc) fc.classList.toggle("hidden", !(user && user.founding_member));
  }

  function showGate() {
    $("#app").classList.add("gated");                    // CSS hides nav/tabbar/notifs
    $("#app").classList.remove("onboarding");            // leaving the funnel
    $$(".view").forEach((v) => v.classList.remove("active"));
    const g = $("#subGate"); if (g) g.classList.remove("hidden");
    applyPricing();
    updateGateForVerification();
    // Meta Pixel: user is viewing the subscription offer (once per page load).
    if (window.CaloriaPixel && !showGate._vc) {
      showGate._vc = true;
      CaloriaPixel.viewContent(billingInterval, planValue(billingInterval), "USD");
    }
  }
  function hideGate() {
    $("#app").classList.remove("gated");
    const g = $("#subGate"); if (g) g.classList.add("hidden");
  }
  function updateGateForVerification() {
    const note = $("#sgNote"), btn = $("#sgCheckout");
    if (!btn) return;
    if (user && user.needs_verification) {
      note && (note.textContent = "Verify your email first to continue.");
    } else {
      applyPricing();
    }
  }

  function route() {
    if (!user) {
      // STEP 1: visitors always get the public landing page — never the paywall.
      $("#app").classList.add("hidden");
      $("#site").classList.remove("hidden");
      closeVerify();
      return;
    }
    // STEP 2 (MANDATORY): no app access until the email is verified. The gate is
    // the ONLY thing on screen — both the app and the marketing site are hidden
    // behind it, so no protected view ever renders and the modal can't be
    // dismissed to reveal anything. (The server enforces this independently.)
    if (user.needs_verification) {
      $("#site").classList.add("hidden");
      $("#app").classList.add("hidden");
      openVerify(user.email);
      return;
    }
    closeVerify();
    $("#site").classList.add("hidden");
    $("#app").classList.remove("hidden");
    updatePlanChip();

    // Premium members go straight into the app (STEP 11: returning premium → app).
    if (hasAccess()) {
      hideGate();
      if (!user.targets) { obReset(); showView("onboard"); }   // premium but not onboarded (rare)
      else { showView("dashboard"); loadDashboard(); }
      return;
    }

    // STEP 4-6: verified but not subscribed. New users run the onboarding
    // questionnaire → personalized results → conversion screen. Returning users
    // who already onboarded skip straight to the subscription screen (STEP 11:
    // never repeat onboarding).
    if (!user.targets) {
      // NEW ORDER: if the questionnaire was already completed before sign-up,
      // attach those answers now (never ask twice). Otherwise run it.
      if (hasStoredOb()) { attachOnboarding(); return; }
      hideGate(); obReset(); showView("onboard");
    } else {
      showGate();
    }
  }

  // Poll for the subscription to activate after returning from Stripe Checkout
  // (the webhook may land a moment after the redirect).
  // ---- Meta Pixel value helpers ----
  // Numeric plan price in USD, taken from /api/config (config.MONTHLY_PRICE_USD /
  // YEARLY_PRICE_USD — the same value Stripe's Price is minted from). Never a
  // hardcoded pixel constant.
  function planValue(interval) {
    // Pixel value only (analytics, not billing). Plans: yearly ($99), monthly
    // ($19.99). Unknown intervals fall back to the monthly price.
    if (interval === "yearly") return cfg.price_yearly_usd || 99;
    return cfg.price_monthly_usd || 19.99;
  }
  // Fire the Meta 'Purchase' event — ONLY from a confirmed, paid activation.
  // Reads the plan chosen at checkout (persisted across the Stripe redirect) so
  // value/currency are accurate; dedups by Stripe session id so a refresh of the
  // success URL can't double-count.
  function firePurchase(sessionId) {
    if (!window.CaloriaPixel) return;
    let pend = null;
    try { pend = JSON.parse(localStorage.getItem("caloria.pendingCheckout") || "null"); } catch (_) {}
    const interval = (pend && pend.interval) || (user && user.plan_interval) || billingInterval;
    const value = (pend && pend.value) || planValue(interval);
    const currency = (pend && pend.currency) || "USD";
    CaloriaPixel.purchase(sessionId || ("t" + Date.now()), interval, value, currency);
    try { localStorage.removeItem("caloria.pendingCheckout"); } catch (_) {}
  }

  async function confirmSubscription(sessionId) {
    showGate();
    const note = $("#sgNote"), btn = $("#sgCheckout");
    if (btn) btn.disabled = true;
    if (note) note.textContent = "Confirming your subscription…";
    // Fast path: verify the checkout session server-side (activates immediately,
    // no dependence on webhook timing). Then poll as a backup for the webhook.
    if (sessionId) {
      try {
        const r = await api("/api/billing/confirm", { method: "POST", body: { session_id: sessionId } });
        if (r && r.user) user = r.user;
      } catch (_) {}
      if (hasAccess()) { firePurchase(sessionId); if (btn) btn.disabled = false; toast("Welcome to Caloria Premium 👑"); route(); return; }
    }
    for (let i = 0; i < 15; i++) {
      try { user = (await api("/api/me")).user; } catch (_) {}
      if (hasAccess()) { firePurchase(sessionId); if (btn) btn.disabled = false; toast("Welcome to Caloria Premium 👑"); route(); return; }
      await new Promise((r) => setTimeout(r, 2500));
    }
    if (btn) btn.disabled = false;
    if (note) note.textContent = "Payment received — still activating. Please refresh in a moment.";
  }

  function showView(name) {
    // Non-premium users may only enter the onboarding/conversion funnel; every
    // real app view stays behind the paywall. (The backend also enforces this on
    // every API call, so this is UX only — not the security boundary.)
    if (user && !hasAccess() && name !== "onboard") { showGate(); return; }
    // Hide the app chrome (tabbar/bell/plan chip) during the onboarding funnel so
    // it reads as a focused, premium flow rather than the full app.
    $("#app").classList.toggle("onboarding", name === "onboard");
    $$(".view").forEach((v) => v.classList.toggle("active", v.dataset.view === name));
    $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === name));
    try { enhanceSelects(); } catch (e) { /* non-fatal: upgrade any native <select> on this view */ }
    window.scrollTo({ top: 0, behavior: "smooth" });
    if (name === "dashboard") loadDashboard();
    if (name === "journey") loadJourney();
    if (name === "account") renderAccount();
    if (name === "workout") { refreshWorkoutGate(); loadWorkout(); }
    if (name === "coach") openCoach();
    if (name === "scan") openScan();
    if (name === "club") loadClub();
    if (name !== "scan") stopCamera();
  }

  // AI Meal Scan is Premium-only. Starter members have app access but no AI, so
  // show the upgrade gate instead of the camera (the backend also rejects the
  // /api/analyze call, so this is UX; it never enables an AI request for Starter).
  function openScan() {
    if (user && !user.has_ai) { stopCamera(); scanStage("locked"); return; }
    // AI member: clear a stale lock (e.g. just upgraded) without disturbing an
    // in-progress capture/result from earlier in the session.
    if (sLocked && !sLocked.classList.contains("hidden")) scanStage("capture");
  }

  /* ===================== landing ===================== */
  $$("[data-scroll]").forEach((b) => b.addEventListener("click", () => {
    const id = b.dataset.scroll;
    if (id === "top") return window.scrollTo({ top: 0, behavior: "smooth" });
    const el = $("#" + id); if (el) el.scrollIntoView({ behavior: "smooth" });
  }));

  // ---- TEMPORARY WEBSITE PROMO (display only) ----------------------------
  // Discounted monthly pricing everywhere: $25 struck through, $19.99 emphasized.
  // Values come from /api/config (the backend single source of truth); the
  // literals here are only fallbacks used until that request returns.
  function applyPricing() {
    const y   = cfg.price_yearly || "$99";
    const m   = cfg.price_monthly || "$19.99";              // emphasized price
    const cmp = cfg.price_monthly_compare || "$25";         // struck-through "was" price
    const trialDays = Number(cfg.trial_days || 0);
    const hasTrial  = trialDays > 0;
    // A standard checkout offers the 3-day free trial; a won Lucky Wheel promo does
    // NOT (it charges the first period immediately). When a wheel offer is active the
    // trial copy is suppressed so we never advertise an offer the backend won't grant.
    const wheelActive = !!readWheelRedemption();
    const showTrial = hasTrial && !wheelActive;
    const trialPrefix = showTrial ? (trialDays + "-day free trial, then ") : "";
    // Homepage pricing: TWO cards (Monthly, Yearly). Populate each from the single
    // pricing source. (Quarterly is retired — its card/setters are removed.)
    const _set = (id, t) => { const el = $("#" + id); if (el) el.textContent = t; };
    _set("pmCompare", cmp); _set("pmAmt", m); _set("pmPer", "/month");
    _set("pmNote", showTrial ? (trialDays + " days free · then " + m + "/month") : "Billed monthly · cancel anytime");
    _set("pyAmt", y); _set("pyPer", "/year");
    _set("pyNote", showTrial ? (trialDays + " days free · then " + y + "/year") : "Billed yearly · best value");
    const amt = billingInterval === "monthly" ? m : y;
    const per = billingInterval === "monthly" ? "/month" : "/year";
    const note = billingInterval === "monthly" ? "Billed monthly · cancel anytime" : "Billed yearly · best value";
    $("#priceAmt") && ($("#priceAmt").textContent = amt);
    $("#pricePer") && ($("#pricePer").textContent = per);
    $("#priceNote") && ($("#priceNote").textContent = note);
    // Struck-through anchor price — always shown on the monthly view.
    const cmpEl = $("#priceCompare");
    if (cmpEl) {
      cmpEl.textContent = cmp;
      cmpEl.style.display = (billingInterval === "monthly") ? "" : "none";
    }
    // "$25 $19.99" in every monthly toggle (paywall / subscription gate / upgrade).
    const monthlyHTML = "<s>" + cmp + "</s> " + m;
    ["upMonthly", "pwMonthly", "sgMonthly"].forEach((id) => { const el = $("#" + id); if (el) el.innerHTML = monthlyHTML; });
    // Yearly savings %, computed from the single pricing source so it's never stale.
    if (cfg.price_monthly_usd && cfg.price_yearly_usd) {
      const pct = Math.round((1 - cfg.price_yearly_usd / (cfg.price_monthly_usd * 12)) * 100);
      if (pct > 0) $$(".save").forEach((el) => (el.textContent = "save " + pct + "%"));
    }
    $("#upYearly") && ($("#upYearly").textContent = y);
    $("#pwYearly") && ($("#pwYearly").textContent = y);
    $("#sgYearly") && ($("#sgYearly").textContent = y);
    // Standard plans carry the 3-day free trial (unless a wheel promo is active).
    const planPer   = (billingInterval === "yearly") ? "/year" : "/month";
    const planAmt   = (billingInterval === "yearly") ? y : m;
    const paidLabel = showTrial
      ? ("Start " + trialDays + "-day free trial")
      : ("Subscribe — " + planAmt + planPer);
    const cleanNote = showTrial
      ? (trialDays + " days free, then " + planAmt + planPer + ". Cancel anytime.")
      : "Your subscription starts today at the price shown and renews automatically. Cancel anytime.";
    $("#paywallTrial") && ($("#paywallTrial").style.display = showTrial ? "" : "none");
    $("#paywallTitle") && ($("#paywallTitle").textContent = showTrial ? "Start your 3-day free trial" : "Subscribe to Caloria Premium");
    $("#paywallCheckout") && ($("#paywallCheckout").textContent = paidLabel);
    $("#paywallNote") && ($("#paywallNote").textContent = cleanNote);
    $("#ubTitle") && ($("#ubTitle").textContent = showTrial ? "Start your 3-day free trial" : "Subscribe to Caloria Premium");
    $("#checkoutBtn") && ($("#checkoutBtn").textContent = paidLabel);
    $("#sgTitle") && ($("#sgTitle").textContent = showTrial ? "Start your 3-day free trial" : "Subscribe to Caloria Premium");
    $("#sgCheckout") && ($("#sgCheckout").textContent = paidLabel);
    $("#sgNote") && ($("#sgNote").textContent = cleanNote);
    $$(".trial-pill, .trial-line").forEach((el) => (el.style.display = showTrial ? "" : "none"));
    $$(".trial-pill").forEach((el) => (el.textContent = trialDays + " days free"));
    // Homepage two plan cards — CTA per plan (trial or immediate subscribe).
    _set("pmBtn", showTrial ? ("Start " + trialDays + "-day free trial") : ("Subscribe — " + m + "/month"));
    _set("pyBtn", showTrial ? ("Start " + trialDays + "-day free trial") : ("Subscribe — " + y + "/year"));
  }

  // The Caloria Starter entry plan is RETIRED — it is no longer offered anywhere in
  // the customer-facing experience. Standard pricing is $19.99/mo and $99/yr (each
  // with a 3-day free trial; plus Lucky Wheel promo first-period discounts: $12
  // first month, $49.99 first year). (Existing Starter subscribers keep
  // their access + "Starter" account label via their own plan flag; nothing here
  // affects that or their billing.)

  /* ---------- 3-second email-capture popup (new visitors only) ---------- */
  const EC_DISMISS = "caloria.ecpop.dismissed";
  let ecShown = false, ecSubmitting = false, ecWired = false;
  function ecEligible() {
    // Not for logged-in members, trialing/active subscribers, native app, or if
    // already dismissed this session.
    if (token || user) return false;
    if (window.CaloriaNative && window.CaloriaNative.isNative) return false;
    try { if (sessionStorage.getItem(EC_DISMISS)) return false; } catch (_) {}
    return true;
  }
  function ecDismiss() {
    const p = $("#ecPop"); if (p) p.classList.add("hidden");
    try { sessionStorage.setItem(EC_DISMISS, "1"); } catch (_) {}
  }
  function ecShow() {
    const p = $("#ecPop");
    if (ecShown || !p || !ecEligible()) return;
    ecShown = true; p.classList.remove("hidden");
  }
  function ecInit() {
    const p = $("#ecPop"); if (!p || ecWired) return;
    ecWired = true;
    $("#ecPopClose") && $("#ecPopClose").addEventListener("click", ecDismiss);
    p.addEventListener("click", (e) => { if (e.target === p) ecDismiss(); });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !p.classList.contains("hidden")) ecDismiss();
    });
    // CTA → start the EXACT same 7-question onboarding flow the main "Join The
    // Club" buttons use. startJoinFlow() loads/resumes answers, shows the
    // questionnaire, and ends at results → membership → registration → Stripe
    // checkout — one shared flow, one shared logic path. No email is collected
    // here; the email is taken later at registration, same as the main button.
    const joinBtn = $("#ecPopJoin");
    joinBtn && joinBtn.addEventListener("click", () => {
      ecDismiss();          // close the popup + mark dismissed for this session
      startJoinFlow();      // identical entry point to every "Join The Club" CTA
    });
    // The Lucky Wheel (js/wheel.js) is now the new-visitor popup, so this legacy
    // 3-second popup no longer auto-opens. The markup + wiring are kept dormant
    // (nothing triggers ecShow) so it can be re-enabled by a one-line change if the
    // wheel is ever turned off. Regular membership is reachable through the normal
    // pricing / subscription-gate flow.
    // setTimeout(ecShow, 3000);   // disabled — replaced by the Lucky Wheel popup
  }

  // Currency is handled entirely by Stripe Adaptive Pricing at checkout — no
  // client-side detection, no manual selector. Hide any legacy currency chooser.
  function initCurrency() {
    $$(".cur-row").forEach((r) => r.classList.add("hidden"));
  }

  // billing toggles (landing + account)
  $$(".bill-toggle").forEach((tg) => {
    tg.querySelectorAll(".bt-opt").forEach((opt) =>
      opt.addEventListener("click", () => {
        tg.querySelectorAll(".bt-opt").forEach((o) => o.classList.remove("active"));
        opt.classList.add("active");
        billingInterval = opt.dataset.interval;
        applyPricing();
      })
    );
  });

  // Homepage pricing cards (no toggle): each "Subscribe" button sets the chosen
  // interval before the data-auth="signup" handler opens the join flow, so the plan
  // the visitor clicked carries through to checkout. The backend remains the source
  // of truth for pricing and for the Lucky-Wheel discount.
  $$(".pp-plan-btn").forEach((b) =>
    b.addEventListener("click", () => { billingInterval = b.dataset.interval || billingInterval; })
  );

  /* ===================== auth modal ===================== */
  // Password visibility toggles (Sign in / Sign up / Reset). Swaps the input
  // type and the eye icon, and keeps the a11y state (aria-pressed/label) in sync.
  $$(".pw-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const inp = document.getElementById(btn.dataset.pw);
      if (!inp) return;
      const show = inp.type === "password";
      inp.type = show ? "text" : "password";
      btn.classList.toggle("on", show);
      btn.setAttribute("aria-pressed", show ? "true" : "false");
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      inp.focus();
    });
  });

  let authMode = "signup";
  const modal = $("#authModal");

  function openAuth(mode) {
    authMode = mode;
    $("#authTitle").textContent = mode === "signup" ? "Join The Club" : "Welcome back, Supermodel";
    $("#authSub").textContent = mode === "signup" ? "Join a community of women building their dream body." : "Log back into the Supermodel Wellness Club.";
    $("#authSubmit").textContent = mode === "signup" ? "Create account" : "Log in";
    $("#nameField").classList.toggle("hidden", mode !== "signup");
    $("#authConsent").classList.toggle("hidden", mode !== "signup");
    $("#authSwitchText").textContent = mode === "signup" ? "Already have an account?" : "New to Caloria?";
    $("#authSwitch").textContent = mode === "signup" ? "Log in" : "Sign up";
    $("#authForgotWrap").classList.toggle("hidden", mode !== "login");
    $("#authError").classList.add("hidden");
    resetAuthRecover();
    modal.classList.add("show");
    renderCaptcha();
    setTimeout(() => $("#authEmail").focus(), 50);
  }

  /* ---------- graceful 409 recovery (email already registered) ---------- */
  // Frontend-only: when signup reports the email is taken, we don't dead-end with
  // a raw error. We offer to log in, or to resend the verification code (neutral —
  // the backend only sends one if that account is genuinely unverified). The
  // backend signup logic and duplicate-email protection are unchanged.
  let _authRecoverWired = false;
  function resetAuthRecover() {
    const r = $("#authRecover"); if (r) r.classList.add("hidden");
    const s = $("#authSubmit"); if (s) s.classList.remove("hidden");
  }
  function showAuthRecover(email) {
    const r = $("#authRecover"); if (!r) return;
    $("#authError").classList.add("hidden");
    $("#authSubmit").classList.add("hidden");   // reduce confusion — recovery is the next step
    $("#authRecoverMsg").textContent =
      "An account with this email already exists. You can log in — or if you haven't " +
      "confirmed your email yet, resend your verification code.";
    r.classList.remove("hidden");
    if (_authRecoverWired) return;
    _authRecoverWired = true;
    // If they change the email after seeing recovery, return to the normal form so
    // a different (unused) address can be submitted directly.
    $("#authEmail").addEventListener("input", () => {
      if (!$("#authRecover").classList.contains("hidden")) resetAuthRecover();
    });
    $("#authRecoverLogin").addEventListener("click", () => {
      const em = $("#authEmail").value.trim();
      openAuth("login");                         // resetAuthRecover() runs inside
      if (em) $("#authEmail").value = em;        // keep their email prefilled
      $("#authPassword").value = "";
      setTimeout(() => { try { $("#authPassword").focus(); } catch (_) {} }, 60);
    });
    $("#authRecoverResend").addEventListener("click", async () => {
      const em = $("#authEmail").value.trim();
      const btn = $("#authRecoverResend"); btn.disabled = true;
      try {
        // Neutral endpoint: sends a code ONLY if that account exists AND is unverified.
        await api("/api/auth/resend", { method: "POST", body: { email: em }, auth: false });
      } catch (_) { /* stay neutral — never reveal account state */ }
      btn.disabled = false;
      closeAuth();
      openVerify(em);                            // let them enter the code to finish
      toast("If that account still needs verifying, we've sent a fresh code 💌");
    });
  }

  /* ---------- Cloudflare Turnstile (env-gated) ---------- */
  let captchaToken = "", captchaWidgetId = null, turnstileLoading = false;
  function turnstileReady() { return !!(cfg && cfg.turnstile_site_key); }
  function loadTurnstile() {
    if (!turnstileReady() || window.turnstile || turnstileLoading) return;
    turnstileLoading = true;
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=__cfReady";
    s.async = true; s.defer = true;
    window.__cfReady = () => renderCaptcha();
    document.head.appendChild(s);
  }
  function renderCaptcha() {
    if (!turnstileReady()) return;
    const el = $("#authCaptcha");
    if (!window.turnstile) { loadTurnstile(); return; }
    if (captchaWidgetId !== null) { try { window.turnstile.reset(captchaWidgetId); } catch (_) {} captchaToken = ""; return; }
    captchaWidgetId = window.turnstile.render(el, {
      sitekey: cfg.turnstile_site_key,
      callback: (t) => { captchaToken = t; },
      "error-callback": () => { captchaToken = ""; },
      "expired-callback": () => { captchaToken = ""; },
    });
  }
  // Turnstile tokens are SINGLE-USE: once a token is submitted (and verified by
  // the backend) it can't be reused. After every auth attempt we reset the
  // widget so a retry — wrong password, taken email, a 429 — gets a fresh token
  // instead of resubmitting a spent one (which the backend would reject).
  function resetCaptcha() {
    if (!turnstileReady() || !window.turnstile || captchaWidgetId === null) return;
    try { window.turnstile.reset(captchaWidgetId); } catch (_) {}
    captchaToken = "";
  }
  function closeAuth() { modal.classList.remove("show"); }

  // NEW ORDER: "Join the Club" (signup) for a signed-out visitor now starts the
  // existing questionnaire first; login still opens the auth form directly.
  $$("[data-auth]").forEach((b) => b.addEventListener("click", () => {
    const m = b.dataset.auth;
    if (m === "signup" && !token) return startJoinFlow();
    openAuth(m);
  }));
  $("#authClose").addEventListener("click", closeAuth);
  modal.addEventListener("click", (e) => { if (e.target === modal) closeAuth(); });
  $("#authSwitch").addEventListener("click", () => {
    const next = authMode === "signup" ? "login" : "signup";
    if (next === "signup" && !token) { closeAuth(); return startJoinFlow(); }
    openAuth(next);
  });

  /* ---------- email verification banner ---------- */
  function updateVerifyBanner() {
    const b = $("#verifyBanner");
    if (b) b.classList.toggle("hidden", !(user && user.needs_verification));
  }

  /* ---------- email verification: 6-digit code ---------- */
  const verifyModal = $("#verifyModal");
  let verifyEmailAddr = "";
  function openVerify(email) {
    verifyEmailAddr = email || (user && user.email) || "";
    $("#verifyEmail").textContent = verifyEmailAddr;
    $("#verifyError").classList.add("hidden");
    $("#verifyResendMsg").textContent = "";
    $("#verifyCodeInput").value = "";
    verifyModal.classList.add("show");
    setTimeout(() => $("#verifyCodeInput").focus(), 60);
  }
  const closeVerify = () => verifyModal.classList.remove("show");
  // The verification gate is MANDATORY and non-dismissable — there is no close
  // button and clicking the backdrop does nothing. The only ways off this screen
  // are: enter a valid code, or log out. This is what makes verification
  // un-bypassable on the client (the server enforces it independently too).
  $("#verifyEnterCode") && $("#verifyEnterCode").addEventListener("click", () => openVerify(user && user.email));
  // Change email (typo at signup): reveal an inline form.
  $("#verifyChangeEmail").addEventListener("click", () => {
    const f = $("#verifyChangeForm");
    f.classList.toggle("hidden");
    if (!f.classList.contains("hidden")) setTimeout(() => $("#verifyNewEmail").focus(), 60);
  });
  $("#verifyChangeForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const newEmail = $("#verifyNewEmail").value.trim();
    const cerr = $("#verifyChangeError"); cerr.classList.add("hidden");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(newEmail)) { cerr.textContent = "Enter a valid email address."; cerr.classList.remove("hidden"); return; }
    $("#verifyChangeSubmit").disabled = true;
    try {
      const r = await api("/api/auth/change-email", { method: "POST", body: { email: newEmail }, auth: !!token });
      if (r && r.user) user = r.user;
      verifyEmailAddr = (r && r.email) || newEmail;
      $("#verifyEmail").textContent = verifyEmailAddr;
      $("#verifyChangeForm").classList.add("hidden");
      $("#verifyNewEmail").value = "";
      $("#verifyResendMsg").textContent = "New code sent to " + verifyEmailAddr + " 💌";
    } catch (ex) { cerr.textContent = (ex && ex.message) || "Couldn't update email."; cerr.classList.remove("hidden"); }
    finally { $("#verifyChangeSubmit").disabled = false; }
  });
  $("#verifyLogout").addEventListener("click", () => doLogout());
  $("#verifyCodeInput").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 6); });
  $("#verifyForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = $("#verifyCodeInput").value.trim();
    const err = $("#verifyError"); err.classList.add("hidden");
    if (code.length !== 6) { err.textContent = "Enter the 6-digit code from your email."; err.classList.remove("hidden"); return; }
    $("#verifySubmit").disabled = true;
    try {
      await api("/api/auth/verify-code", { method: "POST", body: { email: verifyEmailAddr, code }, auth: false });
      try { if (token) user = (await api("/api/me")).user; } catch (_) {}
      closeVerify(); updateVerifyBanner();
      toast("Email verified — welcome to the Club 💗");
      route();
    } catch (ex) { err.textContent = ex.message || "That code is incorrect or has expired."; err.classList.remove("hidden"); }
    finally { $("#verifySubmit").disabled = false; }
  });
  $("#verifyResendBtn").addEventListener("click", async () => {
    const btn = $("#verifyResendBtn"); btn.disabled = true;
    try {
      await api("/api/auth/resend", { method: "POST", body: { email: verifyEmailAddr }, auth: !!token });
      $("#verifyResendMsg").textContent = "New code sent 💌";
    } catch (_) { $("#verifyResendMsg").textContent = "Try again shortly."; }
    setTimeout(() => { btn.disabled = false; $("#verifyResendMsg").textContent = ""; }, 8000);
  });

  /* ---------- forgot / reset password (6-digit code) ---------- */
  const resetModal = $("#resetModal");
  let resetEmailAddr = "";
  let resetCodeVal = "";
  function openResetCode(email) {
    resetEmailAddr = email || "";
    resetCodeVal = "";
    $("#resetEmail").textContent = resetEmailAddr || "your email";
    // Associate the new password with this account so password managers (incl.
    // Safari/iCloud Keychain) offer to UPDATE the saved credential.
    const ru = $("#resetUsername"); if (ru) ru.value = resetEmailAddr || "";
    $("#resetCodeInput").value = "";
    $("#resetPassword").value = "";
    $("#resetCodeError").classList.add("hidden");
    $("#resetError").classList.add("hidden");
    $("#resetResendMsg").textContent = "";
    $("#resetStepCode").classList.remove("hidden");
    $("#resetStepPassword").classList.add("hidden");
    resetModal.classList.add("show");
    setTimeout(() => $("#resetCodeInput").focus(), 60);
  }
  const closeReset = () => resetModal.classList.remove("show");
  $("#resetClose").addEventListener("click", closeReset);
  resetModal.addEventListener("click", (e) => { if (e.target === resetModal) closeReset(); });

  async function requestReset(email) {
    // Neutral response — never reveal whether the account exists. Returns a status
    // so callers can surface the backend cooldown (HTTP 429) instead of a fake
    // "sent" message. A 429 is frequency-based (not existence-based), so showing
    // it leaks nothing; any other error stays neutral (reported as ok).
    try {
      await api("/api/auth/forgot", { method: "POST", body: { email }, auth: false });
      return { ok: true };
    } catch (ex) {
      if (ex && ex.status === 429) {
        const secs = (ex.data && ex.data.retry_after) || 60;
        return { ok: false, retryAfter: secs,
                 message: (ex.data && ex.data.error) || `Please wait ${secs} seconds before requesting another code.` };
      }
      return { ok: true };  // stay neutral on network/other errors
    }
  }
  $("#authForgot").addEventListener("click", async () => {
    const email = $("#authEmail").value.trim();
    if (!email) { $("#authError").textContent = "Enter your email above first."; $("#authError").classList.remove("hidden"); return; }
    const r = await requestReset(email);
    closeAuth();
    openResetCode(email);
    toast(r.ok ? "If that email has an account, a 6-digit code is on its way 💌" : r.message);
  });

  // Only sanitize digits in the code field.
  $("#resetCodeInput").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 6); });

  // Step 1 → validate the code (non-burning), then advance to the password step.
  $("#resetCodeForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = $("#resetCodeInput").value.trim();
    const err = $("#resetCodeError"); err.classList.add("hidden");
    if (code.length !== 6) { err.textContent = "Enter the 6-digit code from your email."; err.classList.remove("hidden"); return; }
    $("#resetCodeSubmit").disabled = true;
    try {
      await api("/api/auth/reset-check", { method: "POST", body: { email: resetEmailAddr, code }, auth: false });
      resetCodeVal = code;
      $("#resetStepCode").classList.add("hidden");
      $("#resetStepPassword").classList.remove("hidden");
      setTimeout(() => $("#resetPassword").focus(), 60);
    } catch (ex) { err.textContent = ex.message || "That code is incorrect or has expired."; err.classList.remove("hidden"); }
    finally { $("#resetCodeSubmit").disabled = false; }
  });

  // Step 2 → set the new password (consumes the code).
  // Best-effort sync of the browser's saved password after a reset. Uses the
  // Credential Management API (Chromium: Chrome/Edge/Android). It's a silent
  // no-op where unsupported (e.g. Safari / iCloud Keychain) and never throws, so
  // it can only help, never break. Not a substitute for the auto-login above —
  // auto-login is what reliably gets the user in regardless of browser.
  async function rememberCredential(email, password) {
    try {
      if (window.PasswordCredential && navigator.credentials && email && password) {
        await navigator.credentials.store(new window.PasswordCredential({ id: email, password, name: email }));
      }
    } catch (_) { /* unsupported / blocked — ignore */ }
  }

  $("#resetForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pw = $("#resetPassword").value;
    const err = $("#resetError"); err.classList.add("hidden");
    $("#resetSubmit").disabled = true;
    try {
      const res = await api("/api/auth/reset", { method: "POST", body: { email: resetEmailAddr, code: resetCodeVal, password: pw }, auth: false });
      if (res && res.token) {
        // Auto-login: the reset returned a fresh session, so sign in directly —
        // the user never re-types the new password (which a saved-password
        // manager can autofill with the OLD value, causing a false login error).
        token = res.token; localStorage.setItem(TOKEN_KEY, token);
        user = res.user;
        // Best-effort: update the browser's SAVED password to the new one so a
        // future manual login can't autofill the stale old value.
        await rememberCredential(resetEmailAddr, pw);
        try { if (window.CaloriaIAP && user) await window.CaloriaIAP.identify(user.id); } catch (_) {}
        closeReset();
        toast("Password updated — you're all set 💗");
        route(); updateVerifyBanner();
      } else {
        // Backward-compatible fallback (older backend without auto-login).
        closeReset();
        toast("Password updated — please log in 💗");
        openAuth("login");
      }
    } catch (ex) {
      // If the code expired between steps, send them back to the code step.
      if (ex.data && ex.data.expired) { $("#resetStepPassword").classList.add("hidden"); $("#resetStepCode").classList.remove("hidden"); $("#resetCodeError").textContent = ex.message; $("#resetCodeError").classList.remove("hidden"); }
      else { err.textContent = ex.message; err.classList.remove("hidden"); }
    } finally { $("#resetSubmit").disabled = false; }
  });

  // Live countdown for a throttled resend (driven by the backend's Retry-After).
  // Keeps the button disabled and ticks the message down once per second,
  // restoring "Resend" exactly when the cooldown hits zero.
  function runResendCooldown(retryAfter) {
    const btn = $("#resetResendBtn"); const msg = $("#resetResendMsg");
    btn.disabled = true;
    let secs = Math.min(Math.max(parseInt(retryAfter, 10) || 60, 1), 60);
    const render = () => { msg.textContent = `Please wait ${secs} second${secs === 1 ? "" : "s"} before requesting another code.`; };
    render();
    const timer = setInterval(() => {
      secs -= 1;
      if (secs <= 0) { clearInterval(timer); btn.disabled = false; msg.textContent = ""; }
      else render();
    }, 1000);
    return timer;
  }

  $("#resetResendBtn").addEventListener("click", async () => {
    const btn = $("#resetResendBtn"); btn.disabled = true;
    const r = await requestReset(resetEmailAddr);
    if (r.ok) {
      $("#resetResendMsg").textContent = "New code sent 💌";
      setTimeout(() => { btn.disabled = false; $("#resetResendMsg").textContent = ""; }, 8000);
    } else {
      // Backend throttled this resend — live countdown, button stays disabled.
      runResendCooldown(r.retryAfter);
    }
  });

  /* ---------- handle post-checkout return on load ---------- */
  async function handleAuthLinks() {
    const p = new URLSearchParams(location.search);
    const co = p.get("checkout");
    if (co) {
      const sessionId = p.get("session_id") || "";
      history.replaceState({}, "", location.pathname);
      if (co === "success" && user && !hasAccess()) { await confirmSubscription(sessionId); }
      // Returned without paying (declined, closed, or cancelled). Give real guidance
      // instead of letting them hammer the same card — repeated declines on one card
      // are what trigger the bank's card_velocity_exceeded block.
      else if (co === "cancel" && user && !hasAccess()) {
        toast("Checkout wasn't completed. If your card was declined, try a different card or contact your bank — repeated attempts on the same card can get temporarily blocked.");
      }
    }
  }

  $("#authForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = $("#authEmail").value.trim();
    const password = $("#authPassword").value;
    const name = $("#authName").value.trim();
    const errEl = $("#authError");
    errEl.classList.add("hidden");
    // When Turnstile is enabled, require a solved token before calling the API —
    // a clearer client-side message than the backend's "Bot check failed", and it
    // avoids spending a request on an unsolved/empty token. No-op when Turnstile
    // isn't configured (turnstileReady() false), so existing behavior is unchanged.
    if (turnstileReady() && !captchaToken) {
      errEl.textContent = "Please complete the verification below, then try again.";
      errEl.classList.remove("hidden");
      return;
    }
    $("#authSubmit").disabled = true;
    try {
      const path = authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
      const body = authMode === "signup" ? { email, password, name } : { email, password };
      if (turnstileReady()) body.captcha_token = captchaToken;
      const res = await api(path, { method: "POST", body, auth: false });
      token = res.token; localStorage.setItem(TOKEN_KEY, token);
      user = res.user;
      // Native only: attach IAP purchases to this account.
      try { if (window.CaloriaIAP && user) await window.CaloriaIAP.identify(user.id); } catch (_) {}
      closeAuth();
      route();
      updateVerifyBanner();
      if (user.needs_verification) {
        // New (or unverified) account → prompt for the 6-digit code right away.
        openVerify(user.email);
        // Don't show a fake "we emailed you" success if the email never went out.
        if (res.verification_email_sent === false) {
          toast("⚠️ We couldn't send your verification email right now. Tap “Resend”, or contact support.");
        }
      } else {
        toast(authMode === "signup" ? "Welcome to Caloria 💗" : "Welcome back 💗");
      }
    } catch (err) {
      // Graceful recovery: signup on an already-registered email → offer log in /
      // resend verification instead of a dead-end error. Login 409s don't happen
      // (wrong creds are 401), so this only affects the signup path.
      if (authMode === "signup" && err.status === 409) {
        showAuthRecover(email);
      } else {
        errEl.textContent = err.message; errEl.classList.remove("hidden");
      }
    } finally {
      $("#authSubmit").disabled = false;
      resetCaptcha();   // single-use token spent — refresh the widget for any retry
    }
  });

  async function doLogout() {
    try { await api("/api/auth/logout", { method: "POST" }); } catch (_) {}
    try { if (window.CaloriaIAP) await window.CaloriaIAP.logout(); } catch (_) {}
    token = null; user = null; localStorage.removeItem(TOKEN_KEY);
    clearOb();                       // don't carry questionnaire answers to another account
    hideGate();
    route();
  }
  $("#logoutBtn").addEventListener("click", doLogout);

  /* ===================== onboarding wizard (premium, multi-step) ===================== */
  const NOW_YEAR = new Date().getFullYear();
  // 7-question assessment (Phase 1b). Keys/values map to the EXISTING
  // nutrition_engine so calorie/macro/coach/workout math is unchanged:
  //   goal  -> fat_loss | muscle_gain | maintenance (engine's 3 values)
  //   diet  -> multi-select; stored as diet_prefs[] + legacy diet_pref (first)
  // Removed from the funnel (defaulted in buildProfile): physique, experience,
  // struggle, confidence, lifestyle.
  const OB_STEPS = [
    { key: "age_confirmed", type: "confirm", title: "First, let's make sure Caloria is right for you.",
      sub: "Caloria is designed for ages 16 and over.",
      checkLabel: "I confirm that I am at least 16 years old." },
    { key: "birth_year", type: "year", title: "What's your year of birth?",
      sub: "We use this to calculate your age — nothing else." },
    { key: "body", type: "body", title: "Let's get to know your body.",
      sub: "We calibrate your calorie & macro targets to you." },
    { key: "activity", type: "single", title: "How active are you?", options: [
      { v: "sedentary", label: "Rarely active", emoji: "🛋️" },
      { v: "light", label: "Lightly active", emoji: "🚶‍♀️" },
      { v: "moderate", label: "Moderately active", emoji: "🏃‍♀️" },
      { v: "active", label: "Very active", emoji: "🔥" },
      { v: "athlete", label: "Athlete", emoji: "🏅" },
    ] },
    { key: "goal", type: "single", title: "What's your main goal?", options: [
      { v: "fat_loss", label: "Lose Weight", emoji: "🔥", sub: "Lean down & tone" },
      { v: "fat_loss", label: "Supermodel Lean Body", emoji: "👠", sub: "Low body fat & defined" },
      { v: "maintenance", label: "Maintain Weight", emoji: "⚖️", sub: "Stay & glow" },
      { v: "muscle_gain", label: "Build Muscle", emoji: "💪", sub: "Sculpt & strengthen" },
      { v: "muscle_gain", label: "Gain Weight", emoji: "🌱", sub: "Add healthy weight" },
    ] },
    { key: "diet", type: "multi", min: 1, title: "How would you describe your diet?",
      sub: "Select all that apply.", options: [
      { v: "none", label: "No Preference", emoji: "🍽️", excl: true },
      { v: "vegetarian", label: "Vegetarian", emoji: "🥗" },
      { v: "vegan", label: "Vegan", emoji: "🌿" },
      { v: "pescatarian", label: "Pescatarian", emoji: "🐟" },
      { v: "non_vegetarian", label: "Non-vegetarian", emoji: "🍗" },
      { v: "high_protein", label: "High-protein", emoji: "🥩" },
      { v: "south_asian", label: "South Asian", emoji: "🍛" },
      { v: "mediterranean", label: "Mediterranean", emoji: "🫒" },
      { v: "dairy_free", label: "Dairy-free", emoji: "🥛" },
      { v: "keto", label: "Keto", emoji: "🥑" },
      { v: "gluten_free", label: "Gluten-free", emoji: "🌾" },
    ] },
    { key: "allergies", type: "multi", min: 1, title: "Any food allergies or ingredients you avoid?",
      sub: "Select all that apply, or choose None.", options: [
      { v: "dairy", label: "Dairy" }, { v: "gluten", label: "Gluten" }, { v: "nuts", label: "Nuts" },
      { v: "egg", label: "Eggs" }, { v: "soy", label: "Soy" }, { v: "fish", label: "Fish" },
      { v: "shellfish", label: "Shellfish" }, { v: "__none", label: "None 🙂", excl: true },
    ] },
  ];
  const AGE_MIN = 16;
  // Funnel phase AFTER the 7 questions: "email" -> "results" -> "membership".
  let obPhase = "questions";
  let obLeadId = null, obLeadEmail = "";
  let obIndex = 0, obAns = {}, obSubmitted = false;
  // ---- NEW ONBOARDING ORDER: questionnaire runs BEFORE account creation ----
  // Answers are kept in temp state (memory + localStorage so they survive a
  // reload / the native app's post-signup reload), then attached to the account
  // right after sign-up + verification. The questionnaire itself is unchanged.
  let obPreviewTargets = null;             // targets computed pre-account (results screen)
  let attaching = false;                   // guards the one-time post-signup attach
  // v2 store keeps answers + current step + phase + lead id, so a refresh or a
  // return later restores the whole funnel exactly where she left off.
  const OB_STORE = "caloria.onboarding.v2";
  function persistOb() {
    try { localStorage.setItem(OB_STORE, JSON.stringify(
      { ans: obAns, i: obIndex, phase: obPhase, lead: obLeadId, email: obLeadEmail })); } catch (_) {}
  }
  function loadOb() {
    try {
      const v = JSON.parse(localStorage.getItem(OB_STORE) || "null");
      if (v && typeof v === "object" && v.ans && typeof v.ans === "object") {
        obAns = v.ans;
        obIndex = Math.min(Math.max(0, v.i | 0), OB_STEPS.length - 1);
        obPhase = v.phase || "questions";
        if (obPhase === "email") obPhase = "questions";   // email-capture step removed from the funnel
        obLeadId = v.lead || null;
        obLeadEmail = v.email || "";
      }
    } catch (_) {}
  }
  function clearOb() {
    obPreviewTargets = null; obPhase = "questions"; obLeadId = null; obLeadEmail = "";
    try { localStorage.removeItem(OB_STORE); } catch (_) {}
  }
  function hasStoredOb() { try { return !!localStorage.getItem(OB_STORE); } catch (_) { return false; } }

  // ---- unit + BMI helpers ----
  // CANONICAL storage never changes: obAns.height is always cm, obAns.weight_lbs
  // is always lbs. Only the *display* unit changes (obAns.height_unit cm|in,
  // obAns.weight_unit lbs|kg). So BMI, validation and buildProfile are untouched.
  const LBS_TO_KG = 0.45359237;   // 1 lb = 0.45359237 kg  (⇒ 1 kg = 2.20462 lb)
  const IN_TO_CM = 2.54;          // 1 inch = 2.54 cm (exact)
  function validHeightCm(v) { return typeof v === "number" && v >= 120 && v <= 220; }
  function validWeightLbs(v) { return typeof v === "number" && v >= 70 && v <= 400; }   // ~32–181 kg
  function bmiFrom(cm, lbs) {
    if (!validHeightCm(cm) || !validWeightLbs(lbs)) return null;
    const kg = lbs * LBS_TO_KG, m = cm / 100;
    return Math.round((kg / (m * m)) * 10) / 10;
  }
  function round1(n) { return (n == null || isNaN(n)) ? null : Math.round(n * 10) / 10; }
  // canonical cm  <->  displayed height (cm or in)
  function cmToDisp(cm, unit) { return cm == null ? null : round1(unit === "in" ? cm / IN_TO_CM : cm); }
  function dispToCm(v, unit) { return (v == null || isNaN(v)) ? null : (unit === "in" ? v * IN_TO_CM : v); }
  // canonical lbs <->  displayed weight (lbs or kg)
  function lbsToDisp(lbs, unit) { return lbs == null ? null : round1(unit === "kg" ? lbs * LBS_TO_KG : lbs); }
  function dispToLbs(v, unit) { return (v == null || isNaN(v)) ? null : (unit === "kg" ? v / LBS_TO_KG : v); }
  function currentAge() {
    const by = obAns.birth_year;
    return (typeof by === "number") ? (NOW_YEAR - by) : null;
  }

  // Anonymous "Join the Club" entry point — show the 7-question assessment first.
  function startJoinFlow() {
    loadOb();                              // resume answers / phase if returning
    obSubmitted = false; obPreviewTargets = null;
    $("#site").classList.add("hidden");
    $("#app").classList.remove("hidden");
    obShow();
    showView("onboard");
  }
  // Exposed so the separate Lucky Wheel module (js/wheel.js) can hand off into the
  // EXACT same onboarding → registration → checkout flow after a visitor claims a
  // won offer — no duplicate funnel.
  window.caloriaStartJoin = startJoinFlow;

  // ---- Lucky Wheel promotional offer (set by js/wheel.js on a win) ----------
  const WHEEL_STORE = "caloria.wheel.v1";
  function readWheelRedemption() {
    // Returns the stored won offer {redemption_id, prize, interval, promo_price,
    // regular_price, renewal_terms, ...} or null. Ignored once logged-in users have
    // their own entitlement, but harmless to read.
    try {
      const raw = localStorage.getItem(WHEEL_STORE);
      if (!raw) return null;
      const o = JSON.parse(raw);
      return (o && o.redemption_id && o.prize) ? o : null;
    } catch (_) { return null; }
  }
  function clearWheelRedemption() {
    try { localStorage.removeItem(WHEEL_STORE); } catch (_) {}
  }

  function obReset() {
    obIndex = 0; obAns = {}; obSubmitted = false; obPreviewTargets = null;
    obPhase = "questions"; obLeadId = null; obLeadEmail = "";
    obShow();
  }

  // Master dispatcher: the single #obStep host shows either a question or one of
  // the post-assessment screens (email -> results -> membership).
  function obShow() {
    if (obPhase === "results") return renderResultsScreen();
    if (obPhase === "membership") return renderMembershipScreen();
    obRender();
  }

  function obRender() {
    const s = OB_STEPS[obIndex];
    $("#obStepBadge").textContent = `Step ${obIndex + 1} of ${OB_STEPS.length}`;
    $("#obBar").style.width = ((obIndex + 1) / OB_STEPS.length * 100) + "%";
    $("#obBack").style.visibility = obIndex === 0 ? "hidden" : "visible";
    const next = $("#obNext");
    next.textContent = "Continue";
    next.classList.remove("hidden");
    const host = $("#obStep");

    if (s.type === "confirm") {
      const checked = obAns[s.key] === true;
      host.innerHTML = `<h3 class="ob-title">${s.title}</h3>${s.sub ? `<p class="ob-sub">${s.sub}</p>` : ""}
        <label class="ob-confirm"><input type="checkbox" id="obConfirm" ${checked ? "checked" : ""}/><span>${s.checkLabel}</span></label>
        <p class="ob-validation hidden" id="obValidation">Please confirm to continue.</p>`;
      $("#obConfirm").addEventListener("change", (e) => {
        obAns[s.key] = e.target.checked;
        if (e.target.checked) obAns.age_confirmed_at = new Date().toISOString();
        $("#obValidation").classList.toggle("hidden", e.target.checked);
        persistOb(); updateObNextState();
      });
    } else if (s.type === "year") {
      const years = [];
      for (let y = NOW_YEAR - AGE_MIN; y >= NOW_YEAR - 90; y--) years.push(y);
      const cur = obAns.birth_year;
      host.innerHTML = `<h3 class="ob-title">${s.title}</h3>${s.sub ? `<p class="ob-sub">${s.sub}</p>` : ""}
        <div class="ob-year">
          <select id="obYear" aria-label="Year of birth">
            <option value="" ${cur == null ? "selected" : ""} disabled>Select your year</option>
            ${years.map((y) => `<option value="${y}" ${cur === y ? "selected" : ""}>${y}</option>`).join("")}
          </select>
        </div>
        <p class="ob-validation hidden" id="obValidation">You must be at least ${AGE_MIN} to use Caloria.</p>`;
      try { enhanceSelect($("#obYear")); } catch (e) { /* non-fatal */ }
      $("#obYear").addEventListener("change", (e) => {
        const y = parseInt(e.target.value, 10);
        obAns.birth_year = isNaN(y) ? null : y;
        const ok = currentAge() != null && currentAge() >= AGE_MIN;
        $("#obValidation").classList.toggle("hidden", ok);
        persistOb(); updateObNextState();
      });
    } else if (s.type === "body") {
      // Display units (default cm / lbs) — the canonical values stay cm + lbs.
      const hu = (obAns.height_unit === "in") ? "in" : "cm";
      const wu = (obAns.weight_unit === "kg") ? "kg" : "lbs";
      const hVal = cmToDisp(obAns.height, hu);
      const wVal = lbsToDisp(obAns.weight_lbs, wu);
      const hCfg = hu === "in"
        ? { min: "47", max: "87", step: "0.1", ph: "e.g. 65" }
        : { min: "120", max: "220", step: "0.1", ph: "e.g. 166" };
      const wCfg = wu === "kg"
        ? { min: "32", max: "181", step: "0.1", ph: "e.g. 64" }
        : { min: "70", max: "400", step: "0.1", ph: "e.g. 140" };
      const unitBtns = (group, cur, a, b) =>
        `<span class="ob-unit" role="group" aria-label="${group} unit">
           <button type="button" class="ob-unit-opt ${cur === a ? "active" : ""}" data-unit="${group}" data-val="${a}">${a}</button>
           <button type="button" class="ob-unit-opt ${cur === b ? "active" : ""}" data-unit="${group}" data-val="${b}">${b}</button>
         </span>`;
      host.innerHTML = `<h3 class="ob-title">${s.title}</h3>${s.sub ? `<p class="ob-sub">${s.sub}</p>` : ""}
        <div class="ob-body">
          <label class="ob-field"><span class="ob-field-head">Height ${unitBtns("height", hu, "cm", "in")}</span>
            <div class="ob-ipair"><input id="obHeight" type="number" inputmode="decimal" min="${hCfg.min}" max="${hCfg.max}" step="${hCfg.step}" placeholder="${hCfg.ph}" value="${hVal != null ? hVal : ""}"/><em id="obHeightU">${hu}</em></div></label>
          <label class="ob-field"><span class="ob-field-head">Weight ${unitBtns("weight", wu, "kg", "lbs")}</span>
            <div class="ob-ipair"><input id="obWeight" type="number" inputmode="decimal" min="${wCfg.min}" max="${wCfg.max}" step="${wCfg.step}" placeholder="${wCfg.ph}" value="${wVal != null ? wVal : ""}"/><em id="obWeightU">${wu}</em></div></label>
        </div>
        <div class="ob-bmi hidden" id="obBmi"></div>
        <p class="ob-validation hidden" id="obValidation">Please enter a valid height and weight.</p>`;
      // Draw BMI from the CANONICAL values only (never mutates them) — used by both
      // the initial render and after a unit switch, so switching units never nudges
      // the stored measurement.
      const drawBmi = () => {
        const bmi = bmiFrom(obAns.height, obAns.weight_lbs);
        const bmiEl = $("#obBmi");
        if (bmi != null) {
          const age = currentAge();
          const note = (age != null && age < 18)
            ? "A guide for your age — not a medical assessment."
            : "For information only — not a medical diagnosis.";
          bmiEl.innerHTML = `<div class="ob-bmi-val">Your Body Mass Index (BMI): <b>${bmi.toFixed(1)}</b></div><small>${note}</small>`;
          bmiEl.classList.remove("hidden");
        } else {
          bmiEl.classList.add("hidden");
        }
      };
      // Per-field handlers: editing one field only rewrites THAT field's canonical
      // (display value → cm / lbs), so editing weight never nudges height, and
      // vice-versa.
      const onHeight = () => {
        const h = parseFloat($("#obHeight").value);
        const cm = dispToCm(isNaN(h) ? null : h, hu);
        obAns.height = cm != null ? round1(cm) : null;         // cm — engine canonical
        drawBmi(); persistOb(); updateObNextState();
      };
      const onWeight = () => {
        const w = parseFloat($("#obWeight").value);
        const lbs = dispToLbs(isNaN(w) ? null : w, wu);
        obAns.weight_lbs = lbs != null ? round1(lbs) : null;   // lbs — converted to kg in buildProfile
        drawBmi(); persistOb(); updateObNextState();
      };
      $("#obHeight").addEventListener("input", onHeight);
      $("#obWeight").addEventListener("input", onWeight);
      // Unit switch: store the chosen display unit, keep the canonical value, and
      // re-render so the input shows the SAME measurement in the new unit.
      host.querySelectorAll(".ob-unit-opt").forEach((btn) => {
        btn.addEventListener("click", () => {
          const g = btn.getAttribute("data-unit"), v = btn.getAttribute("data-val");
          if (g === "height") obAns.height_unit = v; else obAns.weight_unit = v;
          persistOb();
          obRender();   // canonical unchanged → value is preserved, just reconverted
        });
      });
      drawBmi(); updateObNextState();   // derive from canonical WITHOUT rewriting it
    } else if (s.type === "single" || s.type === "multi") {
      const sel = obAns[s.key];
      host.innerHTML = `<h3 class="ob-title">${s.title}</h3>${s.sub ? `<p class="ob-sub">${s.sub}</p>` : ""}
        <div class="ob-options${s.type === "multi" ? " ob-multi" : ""}">` + s.options.map((o, i) => {
          const active = s.type === "multi" ? (Array.isArray(sel) && sel.includes(o.v)) : (sel === o.v && obAns[s.key + "_i"] === i);
          return `<button type="button" class="ob-opt${active ? " sel" : ""}" data-i="${i}" aria-pressed="${active}"><b>${o.emoji ? o.emoji + " " : ""}${o.label}</b>${o.sub ? `<small>${o.sub}</small>` : ""}</button>`;
        }).join("") + `</div>`;
      $$("#obStep .ob-opt").forEach((b) => b.addEventListener("click", () => obPick(s, +b.dataset.i)));
    }
    updateObNextState();
  }

  /* ---------- conversion screen (results + what unlocks) ---------- */
  // Goal → training focus, kept accurate to what the workout generator builds.
  const WORKOUT_FOCUS = {
    fat_loss: "fat-loss & toning sessions",
    muscle_gain: "muscle-sculpting strength work",
    maintenance: "balanced strength & conditioning",
  };
  const LEVEL_LABEL = { beginner: "beginner", intermediate: "intermediate", advanced: "advanced" };
  const DIET_LABEL = {
    none: "balanced", vegetarian: "vegetarian", vegan: "vegan",
    pescatarian: "pescatarian", high_protein: "high-protein",
  };

  function renderConversion() {
    const t = (user && user.targets) || obPreviewTargets || {};
    const goalLabel = obAns.goal_label || "wellness";
    const focus = WORKOUT_FOCUS[obAns.goal] || "personalized training sessions";
    const level = "your";
    const dietArr = Array.isArray(obAns.diet) ? obAns.diet.filter((x) => x !== "none") : [];
    const diet = DIET_LABEL[dietArr[0]] || (dietArr.length ? "personalized" : "balanced");
    // Feature teasers — exciting but accurate to what the app actually delivers.
    const unlocks = [
      ["🍽️", "Your personalized meal plan", `${diet[0].toUpperCase() + diet.slice(1)} meals tuned to your calorie & macro targets.`],
      ["🤖", "Your AI Wellness Coach", "Ask anything, anytime — guidance built around your goal."],
      ["📸", "AI Meal Scan", "Snap a photo and get instant calories, protein, carbs & fats."],
      ["🏋️", "Your workout program", `${focus[0].toUpperCase() + focus.slice(1)}, ready to start.`],
      ["💬", "The Caloria community", "A private circle of women on the same journey."],
      ["🏆", "Progress tracking", "See your streaks and transformation over time."],
    ];
    return `
      <span class="pill pill-aqua ob-ready">Your plan is ready ✨</span>
      <h3 class="ob-title">Your personalized wellness plan is ready</h3>
      <p class="ob-sub">Built for your ${esc(goalLabel)} goal — here are your daily targets.</p>
      <div class="ob-preview">
        <div class="obp-cal"><b>${t.calories || "—"}</b><span>kcal / day</span></div>
        <div class="obp-macros">
          <div><b>${t.protein || "—"}g</b><span>Protein</span></div>
          <div><b>${t.carbs || "—"}g</b><span>Carbs</span></div>
          <div><b>${t.fat || "—"}g</b><span>Fat</span></div>
        </div>
      </div>
      <button type="button" id="obJoinBtn" class="btn btn-glow btn-block btn-lg ob-join-cta">JOIN CALORIA CLUB</button>
      <p class="ob-join-note">${readWheelRedemption() ? "Claim your exclusive offer and unlock your personalized wellness journey." : "Unlock your personalized wellness journey and join Caloria Club."}</p>
      <p class="ob-unlock-head">Everything you unlock when you join 👇</p>
      <div class="ob-unlock">
        ${unlocks.map(([e, title, sub]) => `
          <div class="ob-unlock-item">
            <span class="emo">${e}</span>
            <div><b>${esc(title)}</b><small>${esc(sub)}</small></div>
          </div>`).join("")}
      </div>
      <p class="ob-sub ob-unlock-foot">You're one step away from your full transformation 💗</p>`;
  }

  function validEmailSyntax(s) {
    return typeof s === "string" && s.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
  }
  // A question/screen is "answered" when a valid answer exists. Continue is bound
  // to this for EVERY step/phase, so a user can never advance without answering.
  function isStepAnswered(s) {
    if (!s) return true;
    if (s.type === "confirm") return obAns[s.key] === true;
    if (s.type === "year") return currentAge() != null && currentAge() >= AGE_MIN;
    if (s.type === "body") return validHeightCm(obAns.height) && validWeightLbs(obAns.weight_lbs);
    if (s.type === "single") return obAns[s.key] != null && obAns[s.key] !== "";
    if (s.type === "multi") return Array.isArray(obAns[s.key]) && obAns[s.key].length >= (s.min || 1);
    return true;
  }
  function updateObNextState() {
    const next = $("#obNext"); if (!next) return;
    let ok;
    if (obPhase === "results" || obPhase === "membership") ok = true;
    else ok = isStepAnswered(OB_STEPS[obIndex]);
    next.disabled = !ok;
  }

  function obPick(step, i) {
    const o = step.options[i];
    if (step.type === "multi") {
      let arr = Array.isArray(obAns[step.key]) ? obAns[step.key].slice() : [];
      if (o.excl) {
        // Exclusive option (diet "No Preference", allergies "None"): selecting it
        // clears everything else; tapping it again clears it.
        arr = arr.includes(o.v) ? [] : [o.v];
      } else {
        const exclVals = step.options.filter((x) => x.excl).map((x) => x.v);
        arr = arr.filter((x) => !exclVals.includes(x));   // picking a real option drops the exclusive one
        arr = arr.includes(o.v) ? arr.filter((x) => x !== o.v) : arr.concat(o.v);
      }
      obAns[step.key] = arr;
    } else {
      obAns[step.key] = o.v; obAns[step.key + "_i"] = i; obAns[step.key + "_label"] = o.label;
    }
    persistOb();
    obRender();
  }

  // Build the profile payload the backend nutrition_engine expects. Units and
  // value domains are preserved exactly (height cm, weight kg, goal is one of
  // fat_loss|muscle_gain|maintenance), so calorie/macro/coach/workout math is
  // unchanged. Removed questions are supplied as safe defaults.
  function buildProfile() {
    const dietArr = Array.isArray(obAns.diet) ? obAns.diet.filter((x) => x !== "none") : [];
    const allergyArr = Array.isArray(obAns.allergies) ? obAns.allergies.filter((x) => x !== "__none") : [];
    // Weight is entered in LBS but the engine works in KG — convert here.
    const weightKg = obAns.weight_lbs != null
      ? Math.round(obAns.weight_lbs * LBS_TO_KG * 10) / 10 : 60;
    return {
      gender: "female",
      height: obAns.height != null ? obAns.height : 166,     // cm
      weight: weightKg,                                      // kg (converted from lbs)
      weight_lbs: obAns.weight_lbs != null ? obAns.weight_lbs : null,
      birth_year: obAns.birth_year != null ? obAns.birth_year : NOW_YEAR - 22,
      age_confirmed: obAns.age_confirmed === true,
      age_confirmed_at: obAns.age_confirmed_at || null,
      activity: obAns.activity || "light",
      goal: obAns.goal || "fat_loss",                        // fat_loss | muscle_gain | maintenance
      goal_label: obAns.goal_label || null,
      // Dietary preference: legacy single string (first pick) + full multi array.
      diet_pref: dietArr[0] || "none",
      diet_prefs: dietArr,
      // Safety-critical — persisted and passed to meal plans + AI Coach context.
      allergies: allergyArr,
      // Removed from the funnel → safe defaults so existing coach/workout logic
      // (which may read these from the profile) keeps working unchanged.
      physique: obAns.physique || null,
      level: obAns.experience || "beginner",
      struggle: obAns.struggle || null,
      confidence: obAns.confidence || null,
      lifestyle: obAns.lifestyle || null,
    };
  }

  async function obSubmitProfile() {
    const profile = buildProfile();
    if (token) {
      // Logged in (e.g. premium re-onboard) — save straight to the account.
      user = (await api("/api/onboarding", { method: "POST", body: { profile } })).user;
    } else {
      // NEW ORDER: no account yet — compute targets for the results screen only
      // (same math, nothing saved). Answers are attached after sign-up + verify.
      const r = await api("/api/onboarding/preview", { method: "POST", body: { profile }, auth: false });
      obPreviewTargets = r.targets || {};
    }
    obSubmitted = true;
  }

  // Called by route() once the (now verified) account exists and answers are
  // waiting — attach them via the authenticated endpoint, exactly once.
  async function attachOnboarding() {
    if (attaching) return; attaching = true;
    loadOb();
    try {
      user = (await api("/api/onboarding", { method: "POST", body: { profile: buildProfile() } })).user;
      clearOb();
    } catch (err) {
      attaching = false; hideGate(); obReset(); showView("onboard"); return;  // nothing lost — show the questionnaire
    }
    attaching = false;
    route();   // now has targets → subscription/payment screen
  }

  /* ---------- post-assessment screens (email → results → membership) ---------- */
  function renderEmailCapture() {
    $("#obStepBadge").textContent = "Almost there ✨";
    $("#obBar").style.width = "100%";
    $("#obBack").style.visibility = "visible";
    const next = $("#obNext"); next.textContent = "Continue"; next.classList.remove("hidden");
    $("#obStep").innerHTML = `
      <h3 class="ob-title">Your personalized wellness plan is almost ready.</h3>
      <p class="ob-sub">Where should we send your personalized results?</p>
      <div class="ob-email"><input id="obEmail" type="email" inputmode="email" autocomplete="email"
        placeholder="you@email.com" value="${obLeadEmail ? esc(obLeadEmail) : ""}"/></div>
      <p class="ob-validation hidden" id="obEmailErr"></p>
      <p class="ob-fine">You'll see your results right here on Caloria — no need to check your inbox.
        We'll never share your email.</p>`;
    const el = $("#obEmail");
    el.addEventListener("input", updateObNextState);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); if (!$("#obNext").disabled) submitEmailPhase(); }
    });
    updateObNextState();
    setTimeout(() => { try { el.focus(); } catch (_) {} }, 50);
  }
  function showEmailErr(m) { const e = $("#obEmailErr"); if (e) { e.textContent = m; e.classList.remove("hidden"); } }

  async function submitEmailPhase() {
    const el = $("#obEmail"); const email = el ? el.value.trim() : "";
    if (!validEmailSyntax(email)) { showEmailErr("Please enter a valid email address."); return; }
    const btn = $("#obNext"); btn.disabled = true; btn.textContent = "Saving…";
    try {
      // 1) persist the lead (email + assessment) so results survive a refresh and
      //    the email is on file for later. No account, no password, no code sent.
      const r = await api("/api/lead", { method: "POST", auth: false,
        body: { lead_id: obLeadId, email, profile: buildProfile() } });
      obLeadId = r.lead_id || obLeadId; obLeadEmail = r.email || email;
      // 2) compute personalized targets (same nutrition_engine) for the results.
      if (!obSubmitted || !obPreviewTargets) await obSubmitProfile();
      obPhase = "results"; persistOb(); obShow();
    } catch (err) {
      showEmailErr(err && err.message ? err.message : "Something went wrong. Please try again.");
      btn.disabled = false; btn.textContent = "Continue";
    }
  }

  function renderResultsScreen() {
    // Safety: if we resumed straight onto results without targets (e.g. a page
    // reload), recompute them from the saved answers so the plan never shows blanks.
    if (!token && !obPreviewTargets) {
      obSubmitProfile().then(() => { if (obPhase === "results") renderResultsScreen(); }).catch(() => {});
    }
    $("#obStepBadge").textContent = "Your results ✨";
    $("#obBar").style.width = "100%";
    $("#obBack").style.visibility = "visible";
    $("#obStep").innerHTML = renderConversion();
    // The primary CTA now lives in-content, directly under the macro card (visible
    // without scrolling); the bottom nav button is hidden to avoid two CTAs.
    const next = $("#obNext"); next.classList.add("hidden");
    const join = $("#obJoinBtn");
    // After the results, show the membership offer screen BEFORE handing off to
    // sign-up — so every finisher is presented the $19.99/month offer (charged
    // immediately at Stripe checkout; the free trial has been removed).
    if (join) join.addEventListener("click", () => { obPhase = "membership"; persistOb(); obShow(); });
  }

  function renderMembershipScreen() {
    // Free trial removed — the regular finisher sees the $19.99/month membership
    // offer (charged immediately). Lucky-Wheel winners still see their won offer.
    const wheelO = readWheelRedemption();
    $("#obStepBadge").textContent = wheelO ? "Your offer 🎀" : "Caloria Club";
    $("#obBar").style.width = "100%";
    $("#obBack").style.visibility = "visible";
    $("#obStep").innerHTML = renderMembershipOffer();
    const next = $("#obNext");
    // The results screen hides obNext (its CTA is in-content); the offer uses the
    // footer button as its primary CTA, so make sure it's visible again.
    next.classList.remove("hidden");
    next.textContent = wheelO ? "Claim my offer →" : "Join Caloria Club 💗";
    next.disabled = false;
  }
  function renderMembershipOffer() {
    // Regular membership offer shown right after onboarding — the free trial was
    // removed, so it is a $19.99/month subscription charged immediately. Lucky-Wheel
    // winners see their won promo instead. Price comes from /api/config.
    const wheelO = readWheelRedemption();
    const price = (cfg && cfg.price_monthly) || "$19.99";
    const feats = [
      ["🍽️", "Personalized nutrition & meal plans", "Built around your calorie & macro targets."],
      ["🏋️", "Personalized workouts", "Training that matches your goal and level."],
      ["🤖", "AI Supermodel Coach", "Ask anything, anytime — guidance built around you."],
      ["📸", "AI Meal Scan", "Snap a photo for instant calories, protein, carbs & fats."],
      ["🏆", "Progress tracking", "See your streaks and transformation over time."],
      ["💬", "Private wellness community", "A circle of women on the same journey."],
    ];
    let head, foot;
    if (wheelO) {
      // Lucky Wheel winner — show the exact won offer (promo price → regular
      // renewal). Prices/terms come from the backend spin response.
      head = `
      <span class="pill pill-aqua ob-ready">🎀 Your exclusive offer</span>
      <h3 class="ob-title">${esc(wheelO.promo_price || "")} ${esc(wheelO.offer_label || "")}</h3>
      <p class="ob-sub"><s>${esc(wheelO.regular_price || "")}</s> <b>${esc(wheelO.promo_price || "")}</b> — ${esc(wheelO.renewal_terms || "Cancel anytime.")}</p>`;
      foot = `<p class="ob-sub ob-unlock-foot">Create your account on the next step to claim it 💗</p>`;
    } else {
      head = `
      <span class="pill pill-aqua ob-ready">Caloria Club Premium</span>
      <h3 class="ob-title">Join Caloria Club</h3>
      <p class="ob-sub">Full Premium access for <b>${esc(price)}/month</b> — billed today, cancel anytime.</p>`;
      foot = `<p class="ob-sub ob-unlock-foot">Create your account on the next step to get started 💗</p>`;
    }
    return `
      ${head}
      <div class="ob-unlock">
        ${feats.map(([e, title, sub]) => `
          <div class="ob-unlock-item"><span class="emo">${e}</span>
            <div><b>${esc(title)}</b><small>${esc(sub)}</small></div></div>`).join("")}
      </div>
      ${foot}`;
  }

  // Phase 1b bridge: hand off to the EXISTING account + checkout flow with the
  // captured email prefilled.
  function startMembership() {
    persistOb();
    if (token) { route(); return; }
    openAuth("signup");
    const em = $("#authEmail"); if (em && obLeadEmail) em.value = obLeadEmail;
  }

  $("#obBack").addEventListener("click", () => {
    if (obPhase === "membership") { obPhase = "results"; persistOb(); obShow(); return; }
    if (obPhase === "results") { obPhase = "questions"; persistOb(); obShow(); return; }
    if (obIndex > 0) { obIndex--; persistOb(); obRender(); }
  });
  $("#obNext").addEventListener("click", async () => {
    if ($("#obNext").disabled) return;                 // hard gate: never advance unanswered
    if (obPhase === "results") { obPhase = "membership"; persistOb(); obShow(); return; }
    if (obPhase === "membership") return startMembership();
    // questions phase
    const s = OB_STEPS[obIndex];
    if (!isStepAnswered(s)) { const v = $("#obValidation"); if (v) v.classList.remove("hidden"); return; }
    if (obIndex < OB_STEPS.length - 1) { obIndex++; persistOb(); obRender(); }
    else {
      // After the final question → compute personalized targets, then show the
      // results IMMEDIATELY (the email-capture step has been removed). Answers are
      // still attached to the account after sign-up + verification, unchanged.
      const btn = $("#obNext");
      btn.disabled = true; const prevLabel = btn.textContent; btn.textContent = "Building your plan…";
      try {
        if (!obSubmitted || !obPreviewTargets) await obSubmitProfile();
        obPhase = "results"; persistOb(); obShow();
      } catch (err) {
        btn.disabled = false; btn.textContent = prevLabel || "Continue";
        const v = $("#obValidation");
        if (v) { v.textContent = (err && err.message) || "Couldn't build your plan — please try again."; v.classList.remove("hidden"); }
      }
    }
  });
  obReset();

  /* ===================== app nav ===================== */
  $$("[data-view]").forEach((el) => el.addEventListener("click", (e) => {
    if (el.tagName === "SECTION") return;
    showView(el.dataset.view);
  }));

  /* ===================== dashboard ===================== */
  function isToday(iso) {
    if (!iso) return true;
    const d = new Date(iso.replace(" ", "T") + (iso.includes("Z") ? "" : "Z"));
    return d.toDateString() === new Date().toDateString();
  }

  async function loadDashboard() {
    if (!user) return;
    loadRitual();
    loadNotifications();
    $("#dashGreeting").textContent = `Welcome back, ${user.name || "there"} 💗`;
    $("#dashDate").textContent = new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
    const t = user.targets || { calories: 2000, protein: 120, carbs: 200, fat: 60 };

    let meals = [];
    try { meals = (await api("/api/meals")).meals || []; } catch (_) {}
    const today = meals.filter((m) => isToday(m.created_at));

    let cal = 0, p = 0, c = 0, f = 0;
    today.forEach((m) => { cal += m.calories || 0; p += m.protein || 0; c += m.carbs || 0; f += m.fats || 0; });

    const left = Math.max(0, Math.round(t.calories - cal));
    const pct = Math.min(100, Math.round((cal / t.calories) * 100));
    $("#calRing").style.setProperty("--p", pct + "%");
    $("#dashCalLeft").textContent = left;
    $("#dashEaten").textContent = Math.round(cal);
    $("#dashTarget").textContent = t.calories;
    setBar("#barP", "#valP", p, t.protein);
    setBar("#barC", "#valC", c, t.carbs);
    setBar("#barF", "#valF", f, t.fat);

    // Daily motivation + dynamic progress banner (local, no API).
    renderMotivation({
      streak: computeStreak(meals),
      daysThisWeek: daysLoggedThisWeek(meals),
      mealsToday: today.length,
      proteinPct: t.protein ? Math.round((p / t.protein) * 100) : 0,
      calPct: pct,
    });

    renderWall(today);
    $("#dashUpgrade").classList.toggle("hidden", user.plan === "premium");
  }
  function setBar(bar, val, eaten, target) {
    $(bar).style.width = Math.min(100, (eaten / target) * 100) + "%";
    $(val).textContent = `${Math.round(eaten)}/${target}g`;
  }

  /* ===================== Journey hub (motivation · progress · retention) ===================== */
  let journeyLoaded = false;
  const levelClass = (lvl) => "lvl-" + String(lvl || "").toLowerCase();
  async function loadJourney() {
    let j;
    try { j = await api("/api/journey"); }
    catch (err) { if (err.status === 401) { token = null; user = null; localStorage.removeItem(TOKEN_KEY); return route(); } return; }

    $("#jrDaily").textContent = j.daily_message;
    $("#jrIdentity").textContent = j.identity_line || "";
    $("#jrFuture").textContent = j.future_you;

    // patterns (only show when we have enough signal)
    const pats = j.patterns || [];
    $("#jrPatternsCard").classList.toggle("hidden", pats.length === 0);
    $("#jrPatterns").innerHTML = pats.map((p) => `<li>${esc(p)}</li>`).join("");
    // glow-up insights
    $("#jrGlowInsights").innerHTML = (j.glow_up_insights || []).map((g) => `<li>${esc(g)}</li>`).join("");

    // glow score — aspirational empty state when there's no data yet
    const noData = (j.totals && j.totals.meals_logged === 0);
    $("#jrGlow").textContent = noData ? "—" : j.glow_score;
    $("#jrGlowBar").style.width = (noData ? 0 : j.glow_score) + "%";
    const d = j.glow_dimensions;
    $("#jrDims").innerHTML = noData
      ? `<div class="jr-glow-empty">Log your first meal and your Glow Score comes alive — Skin, Energy, Bloating &amp; Recovery support, all personalized to you. ✨</div>`
      : [
        ["Skin Support", d.skin_support], ["Energy Support", d.energy_support],
        ["Bloating Risk", d.bloating_risk], ["Recovery Support", d.recovery_support],
      ].map(([k, v]) => `<div class="jr-dim"><span>${k}</span><b class="${levelClass(v)}">${esc(v)}</b></div>`).join("");

    // transformation journey
    $("#jrStageName").textContent = `Stage ${j.stage.number}: ${j.stage.name}`;
    $("#jrStageBlurb").textContent = j.stage.blurb;
    $("#jrStages").innerHTML = j.stages.map((s) =>
      `<div class="jr-stage ${s.reached ? "done" : ""}"><i>${s.number}</i><span>${esc(s.name)}</span></div>`).join("");
    $("#jrNextStage").textContent = j.next_stage
      ? `${j.next_stage.days_to_go} more day${j.next_stage.days_to_go !== 1 ? "s" : ""} of showing up to reach ${j.next_stage.name}.`
      : "You've reached the final stage. This is who you are now. 👑";

    // streak
    $("#jrStreak").textContent = j.streak.current;
    $("#jrStreakTier").textContent = j.streak.tier || (j.streak.current ? "Keep it alive" : "Start your streak today");
    $("#jrLongest").textContent = j.streak.longest ? `Longest: ${j.streak.longest} days` : "";

    // weekly review
    $("#jrWins").innerHTML = j.weekly_review.wins.map((w) => `<li>✔ ${esc(w)}</li>`).join("");
    $("#jrFocus").innerHTML = j.weekly_review.next_week_focus.map((f) => `<li>→ ${esc(f)}</li>`).join("");

    // milestones
    $("#jrMiles").innerHTML = j.milestones.map((m) => `<li>${esc(m)}</li>`).join("");

    // achievements
    $("#jrBadges").innerHTML = j.achievements.map((a) =>
      `<div class="jr-badge ${a.unlocked ? "unlocked" : "locked"}" title="${esc(a.desc)}">
        <span class="jr-badge-emoji">${a.unlocked ? a.emoji : "🔒"}</span>
        <b>${esc(a.title)}</b><small>${esc(a.desc)}</small></div>`).join("");

    // celebrate newly-unlocked badges (in-app notification)
    if (j.new_achievements && j.new_achievements.length && journeyLoaded === false) {
      j.new_achievements.forEach((a, i) => setTimeout(() => toast(`${a.emoji} Achievement unlocked: ${a.title}`), 600 + i * 1400));
    }
    journeyLoaded = true;
  }

  /* ===================== Daily Ritual system ===================== */
  let ritualState = null, checkinSel = {}, checkinShownFor = null;
  function ritualGreeting() { const h = new Date().getHours(); return h < 12 ? "Good morning ☀️" : h < 17 ? "Good afternoon 🌤️" : "Good evening 🌙"; }
  const cap = (f) => f[0].toUpperCase() + f.slice(1);

  async function loadRitual() {
    let r; try { r = await api("/api/ritual"); } catch (_) { return; }
    ritualState = r;
    const rc = $("#ritualCard");
    if (r.morning_done) {
      rc.classList.remove("rc-cta"); rc.onclick = null;
      rc.innerHTML = `<div class="rc-coach"><span class="rc-coach-label">Today's coach message</span><p>${esc(r.coach_message)}</p></div>`;
    } else {
      rc.classList.add("rc-cta"); rc.onclick = openCheckin;
      rc.innerHTML = `<div class="rc-cta-in"><div><b>${ritualGreeting()}</b><small>How are you feeling today? · 10-second daily ritual</small></div><span class="rc-go">Check in →</span></div>`;
    }
    $("#bvScore").textContent = r.best_version.score + "%";
    $("#bvBar").style.width = r.best_version.score + "%";
    $("#bvMsg").textContent = r.best_version.message;
    $("#srStreak").textContent = r.streak.current;
    const fb = $("#freezeBtn");
    fb.disabled = !r.freeze.available;
    fb.textContent = r.freeze.available ? "❄️ Protect streak" : "❄️ Protected this week";
    const q = r.quest;
    $("#questCard").classList.toggle("hidden", !q.active);
    $("#questProgress").textContent = `${q.completed}/${q.total} complete`;
    $("#questSteps").innerHTML = q.steps.map((s) => `<div class="quest-step${s.done ? " done" : ""}"><i>${s.done ? "✓" : s.day}</i><span>${esc(s.title)}</span></div>`).join("");
    $("#sundayResetBtn").classList.toggle("hidden", !r.sunday_reset.is_sunday);
    $("#reflectOpts").innerHTML = r.options.reflection.map((v) => `<button class="reflect-opt" data-val="${esc(v)}">${esc(v)}</button>`).join("");
    // auto-prompt the morning check-in once per day
    if (r.show_morning && checkinShownFor !== r.date && localStorage.getItem("caloria.ci." + r.date) !== "1") {
      checkinShownFor = r.date; setTimeout(openCheckin, 500);
    }
    // gentle evening reflection prompt (once per day)
    if (r.show_evening && localStorage.getItem("caloria.re." + r.date) !== "1") {
      localStorage.setItem("caloria.re." + r.date, "1");
      setTimeout(() => $("#reflectModal").classList.add("show"), 800);
    }
  }

  function openCheckin() {
    checkinSel = {};
    $("#checkinGreeting").textContent = ritualGreeting();
    ["energy", "mood", "sleep", "hydration"].forEach((f) => {
      $("#ci" + cap(f)).innerHTML = ritualState.options[f].map((v) => `<button class="ci-chip" data-field="${f}" data-val="${esc(v)}">${esc(v)}</button>`).join("");
    });
    $("#checkinError").classList.add("hidden");
    $("#checkinModal").classList.add("show");
  }
  $("#checkinModal").addEventListener("click", (e) => {
    if (e.target.classList.contains("ci-chip")) {
      const f = e.target.dataset.field; checkinSel[f] = e.target.dataset.val;
      e.target.parentElement.querySelectorAll(".ci-chip").forEach((b) => b.classList.toggle("sel", b === e.target));
    }
    if (e.target === $("#checkinModal")) $("#checkinModal").classList.remove("show");
  });
  $("#checkinClose").addEventListener("click", () => { $("#checkinModal").classList.remove("show"); if (ritualState) localStorage.setItem("caloria.ci." + ritualState.date, "1"); });
  $("#checkinSubmit").addEventListener("click", async () => {
    const need = ["energy", "mood", "sleep", "hydration"].filter((f) => !checkinSel[f]);
    if (need.length) { $("#checkinError").textContent = "Tap one option for each — it only takes a moment 💗"; $("#checkinError").classList.remove("hidden"); return; }
    $("#checkinSubmit").disabled = true;
    try {
      ritualState = await api("/api/ritual/checkin", { method: "POST", body: checkinSel });
      $("#checkinModal").classList.remove("show");
      localStorage.setItem("caloria.ci." + ritualState.date, "1");
      loadRitual();
      toast("Check-in complete 💗");
      if (ritualState.coach_message) setTimeout(() => toast(ritualState.coach_message), 1100);
    } catch (e) { $("#checkinError").textContent = e.message; $("#checkinError").classList.remove("hidden"); }
    finally { $("#checkinSubmit").disabled = false; }
  });

  $("#reflectModal").addEventListener("click", async (e) => {
    if (e.target.classList.contains("reflect-opt")) {
      try { ritualState = await api("/api/ritual/reflect", { method: "POST", body: { reflection: e.target.dataset.val } });
        $("#reflectModal").classList.remove("show"); toast("Reflection saved 🌙 Rest well — tomorrow's another chance."); } catch (_) {}
    }
    if (e.target === $("#reflectModal")) $("#reflectModal").classList.remove("show");
  });
  $("#reflectClose").addEventListener("click", () => $("#reflectModal").classList.remove("show"));

  $("#freezeBtn").addEventListener("click", async () => {
    try { ritualState = await api("/api/ritual/freeze", { method: "POST", body: {} }); loadRitual(); toast("❄️ Streak protected — your momentum is safe."); }
    catch (e) { toast(e.message || "Couldn't protect your streak right now."); }
  });

  $("#sundayResetBtn").addEventListener("click", () => {
    const s = ritualState.sunday_reset;
    $("#sundayStats").innerHTML = [["Days active", s.consistency.days_this_week], ["Workouts", s.workouts_this_week], ["Streak", s.streak.current + " 🔥"], ["Glow", s.glow_score]]
      .map(([k, v]) => `<div class="ss-stat"><b>${v}</b><span>${k}</span></div>`).join("");
    $("#sundayWins").innerHTML = s.wins.map((w) => `<li>✔ ${esc(w)}</li>`).join("");
    $("#sundayImprove").textContent = s.biggest_improvement;
    $("#sundayFocus").innerHTML = s.next_week_focus.map((f) => `<li>→ ${esc(f)}</li>`).join("");
    $("#sundayTrends").innerHTML = [["Mood", s.mood_trend], ["Energy", s.energy_trend], ["Check-ins", s.checkins_this_week + " this week"]]
      .map(([k, v]) => `<div class="sunday-trend"><span>${k}</span><b>${esc(String(v))}</b></div>`).join("");
    $("#sundayCraving").textContent = s.craving_insight;
    $("#sundayFutureYou").textContent = s.future_you_reflection;
    $("#sundayModal").classList.add("show");
  });
  $("#sundayClose").addEventListener("click", () => $("#sundayModal").classList.remove("show"));
  $("#sundayDone").addEventListener("click", () => $("#sundayModal").classList.remove("show"));

  // shareable milestone cards
  function openShare(headline, sub) {
    $("#shareHeadline").textContent = headline;
    $("#shareSub").textContent = sub || "Building my best version";
    $("#shareModal").classList.add("show");
  }
  $("#shareClose").addEventListener("click", () => $("#shareModal").classList.remove("show"));
  $("#shareModal").addEventListener("click", (e) => { if (e.target === $("#shareModal")) $("#shareModal").classList.remove("show"); });
  // tap the streak to share it
  document.addEventListener("click", (e) => {
    const f = e.target.closest(".sr-flame");
    if (f && ritualState && ritualState.streak.current > 0) openShare(`✨ ${ritualState.streak.current} Day Streak`, "Showing up for my best version");
  });

  /* ===================== in-app notifications (personalized) ===================== */
  let notifItems = [], notifHasNew = false;
  async function loadNotifications() {
    try { const r = await api("/api/notifications"); notifItems = r.notifications || []; notifHasNew = !!r.has_new; }
    catch (_) { return; }
    $("#notifDot").classList.toggle("hidden", !notifHasNew);  // badge only for genuinely new items
    renderNotifList();
  }
  function renderNotifList() {
    const list = $("#notifList");
    if (!notifItems.length) {
      list.innerHTML = `<div class="notif-empty">You're all caught up ✨</div>`;
      return;
    }
    list.innerHTML = notifItems.map((n, i) => `
      <button class="notif-item tone-${esc(n.tone || "info")}" data-i="${i}">
        <span class="notif-icon">${n.icon || "✨"}</span>
        <span class="notif-text"><b>${esc(n.title)}</b><small>${esc(n.body)}</small></span>
      </button>`).join("");
    $$("#notifList .notif-item").forEach((b) => b.addEventListener("click", () => {
      const n = notifItems[+b.dataset.i];
      closeNotif();
      if (n.action === "checkin") { if (typeof openCheckin === "function" && ritualState) openCheckin(); else showView("dashboard"); }
      else if (n.action === "freeze") { showView("dashboard"); const fb = $("#freezeBtn"); if (fb && !fb.disabled) fb.click(); }
      else showView("dashboard");
    }));
  }
  function openNotif() {
    $("#notifOverlay").classList.add("show");
    renderNotifList();
    // mark the shown notifications seen → clears the dot + starts their cooldown
    const keys = notifItems.map((n) => n._key).filter(Boolean);
    if (keys.length) api("/api/notifications/seen", { method: "POST", body: { keys } }).catch(() => {});
    notifHasNew = false; $("#notifDot").classList.add("hidden");
  }
  function closeNotif() { $("#notifOverlay").classList.remove("show"); }
  $("#notifBell").addEventListener("click", openNotif);
  $("#notifClose").addEventListener("click", closeNotif);
  $("#notifOverlay").addEventListener("click", (e) => { if (e.target === $("#notifOverlay")) closeNotif(); });

  /* ===================== daily motivation (local, no API) ===================== */
  // 94 unique, supportive messages across: Confidence · Consistency · Healthy
  // Habits · Fitness · Self Discipline · Self Love · Progress Tracking · Mindset.
  // No medical claims, no weight-loss promises.
  const MOTIVATION_QUOTES = [
    // Confidence Boost
    "You are capable of more than you realize.",
    "Confidence is built one small win at a time.",
    "You don't have to feel ready to begin.",
    "The way you speak to yourself matters — be kind.",
    "You are allowed to take up space and feel strong.",
    "Your worth isn't measured by a number.",
    "Stand tall — you've earned your place here.",
    "Every time you show up, your confidence grows.",
    "You are becoming the person you're meant to be.",
    "Believe in the effort you're putting in.",
    "Strong is a feeling, and it's already inside you.",
    "You are stronger than the excuse trying to stop you.",
    // Consistency
    "Consistency beats motivation.",
    "Small actions repeated daily create massive results.",
    "Show up, even on the days you don't feel like it.",
    "Progress lives in the boring, repeated days.",
    "You don't need to be perfect. You just need to keep going.",
    "One good day is a choice. Many good days are a habit.",
    "Discipline is choosing what you want most over what you want now.",
    "The streak you keep today builds the life you want tomorrow.",
    "Done consistently beats done perfectly.",
    "Keep stacking small wins — they add up.",
    "Showing up is the whole secret.",
    "Today's effort is tomorrow's momentum.",
    // Healthy Habits
    "Healthy isn't a destination, it's a daily practice.",
    "Build habits you can keep for life, not just this week.",
    "Nourish your body — it's the only home you'll ever have.",
    "A balanced plate is a form of self-respect.",
    "Hydrate, move, rest, repeat.",
    "Choose foods that make you feel energized, not restricted.",
    "Good habits are the foundation of a good life.",
    "Make the healthy choice the easy choice.",
    "Your habits today are shaping your future self.",
    "Eat to fuel your goals, not to punish your body.",
    "Rest is part of the work, too.",
    "Small healthy swaps add up to big change.",
    // Fitness Motivation
    "Your body can do amazing things — give it the chance.",
    "Movement is a celebration of what your body can do.",
    "Train because you love your body, not because you hate it.",
    "Every workout is a deposit in your future self.",
    "You won't always be motivated — that's why we build discipline.",
    "Sweat now, shine later.",
    "The hardest step is the one out the door.",
    "Strong days start with showing up.",
    "Progress, not perfection, in every rep.",
    "Your only competition is who you were yesterday.",
    "Move your body in a way that feels good today.",
    "Energy creates energy — start and the rest follows.",
    // Self Discipline
    "Discipline is self-care in disguise.",
    "Motivation gets you started, discipline keeps you going.",
    "Do it tired. Do it busy. Do it anyway.",
    "Future you is built by present-you's choices.",
    "Willpower is a muscle — it grows when you use it.",
    "Choose the habit, even when the mood disagrees.",
    "Discipline today, freedom tomorrow.",
    "The promises you keep to yourself matter most.",
    "Stay committed to your decisions, flexible in your approach.",
    "Small disciplines repeated build unstoppable momentum.",
    // Self Love
    "Be patient with yourself — you're doing your best.",
    "You deserve the same kindness you give others.",
    "Progress doesn't require self-criticism.",
    "Talk to yourself like someone you love.",
    "Your body is worthy of care at every stage.",
    "Rest without guilt — you've earned it.",
    "You are more than a goal weight or a number.",
    "Celebrate how far you've come.",
    "Self-love is choosing your wellbeing, again and again.",
    "You're allowed to be proud of small steps.",
    "Grace over guilt, always.",
    "Treat your body as a partner, not a project.",
    // Progress Tracking
    "What gets tracked gets improved.",
    "Every entry is proof you showed up.",
    "Look how far you've come, not how far you have to go.",
    "Progress is rarely loud — keep noticing the small wins.",
    "Your data tells a story of effort. Be proud of it.",
    "Tracking turns intention into action.",
    "Awareness is the first step to change.",
    "Each logged day is a brick in your foundation.",
    "Measure progress in habits, not just numbers.",
    "Consistency in tracking builds consistency in life.",
    // Mindset
    "Your future self will thank you for today's choices.",
    "Mindset is the muscle that moves everything else.",
    "Setbacks are setups for comebacks.",
    "You can restart your day at any moment.",
    "Focus on the next right choice, not the whole journey.",
    "Done is better than perfect.",
    "You're one decision away from a better day.",
    "Growth happens just outside your comfort zone.",
    "Trust the process you're building.",
    "Comparison steals joy — run your own race.",
    "A missed day is data, not failure.",
    "How you respond matters more than what happened.",
    "Think progress, not perfection.",
    "Your effort compounds, even when you can't see it yet.",
  ];
  // Local day number — changes once per day, so the quote rotates automatically.
  function localDayNumber() {
    return Math.floor((Date.now() - new Date().getTimezoneOffset() * 60000) / 86400000);
  }
  function dailyQuote() { return MOTIVATION_QUOTES[localDayNumber() % MOTIVATION_QUOTES.length]; }

  function loggedDaySet(meals) {
    const s = new Set();
    (meals || []).forEach((m) => { const d = new Date(m.created_at); if (!isNaN(d)) s.add(d.toDateString()); });
    return s;
  }
  function computeStreak(meals) {
    const set = loggedDaySet(meals);
    let streak = 0; const d = new Date();
    if (!set.has(d.toDateString())) d.setDate(d.getDate() - 1);  // today not done yet ≠ broken streak
    while (set.has(d.toDateString())) { streak++; d.setDate(d.getDate() - 1); }
    return streak;
  }
  function daysLoggedThisWeek(meals) {
    const set = loggedDaySet(meals); let n = 0; const d = new Date();
    for (let i = 0; i < 7; i++) { if (set.has(d.toDateString())) n++; d.setDate(d.getDate() - 1); }
    return n;
  }
  // Contextual progress/achievement message — never medical, never a weight promise.
  function progressMessage(s) {
    if (s.streak >= 30) return { label: "Achievement", icon: "🏆", msg: "One month of consistency completed. Incredible." };
    if (s.streak >= 14) return { label: "Achievement", icon: "🔥", msg: "Two weeks strong — you're building habits that last." };
    if (s.streak >= 7)  return { label: "Achievement", icon: "🔥", msg: "One week of consistency completed. Keep the streak alive." };
    if (s.streak >= 5)  return { label: "Streak", icon: "🔥", msg: `${s.streak}-day streak unlocked. You're showing up for yourself.` };
    if (s.streak >= 3)  return { label: "Streak", icon: "🔥", msg: `${s.streak}-day streak unlocked.` };
    if (s.proteinPct >= 100) return { label: "Goal hit", icon: "💪", msg: "Protein goal achieved today. Great fuel for your body." };
    if (s.streak === 2) return { label: "Progress", icon: "✨", msg: "Two days in a row — momentum is building." };
    if (s.mealsToday >= 1) return { label: "Progress", icon: "🌱", msg: "You logged today. Every healthy choice compounds over time." };
    if (s.daysThisWeek >= 1) return { label: "Welcome back", icon: "💗", msg: "Showing up is the habit. Let's log today." };
    return null;
  }
  function renderMotivation(s) {
    const banner = $("#motivationBanner"); if (!banner) return;
    const ctx = progressMessage(s);
    $("#mbIcon").textContent = ctx ? ctx.icon : "✨";
    $("#mbLabel").textContent = ctx ? ctx.label : "Daily motivation";
    $("#mbMsg").textContent = ctx ? ctx.msg : dailyQuote();
    banner.classList.remove("hidden");
  }

  function renderWall(meals) {
    const list = $("#wallList"), empty = $("#wallEmpty");
    list.innerHTML = "";
    empty.classList.toggle("hidden", meals.length !== 0);
    meals.forEach((m) => {
      const el = document.createElement("div");
      el.className = "meal-item";
      el.innerHTML = `
        <div class="meal-thumb">${m.image ? `<img src="${esc(m.image)}" alt=""/>` : "🍽️"}</div>
        <div class="meal-info">
          <h4>${esc(m.name || "Meal")}</h4>
          <div class="meal-macros">P ${r1(m.protein)}g · C ${r1(m.carbs)}g · F ${r1(m.fats)}g${m.fiber != null ? ` · Fb ${r1(m.fiber)}g` : ""}</div>
        </div>
        <div class="meal-cal">${Math.round(m.calories || 0)}<small style="font-size:11px;color:var(--ink-soft)"> kcal</small></div>
        <button class="meal-del" data-del="${m.id}" aria-label="Remove">×</button>`;
      list.appendChild(el);
    });
    $$("[data-del]", list).forEach((b) => b.addEventListener("click", async () => {
      try { await api(`/api/meals?id=${b.dataset.del}`, { method: "DELETE" }); loadDashboard(); toast("Meal removed"); } catch (_) {}
    }));
  }

  /* ===================== camera + scan ===================== */
  // Native mobile behavior: "Take Photo" uses a capture input (opens the device
  // camera directly); "Choose from Gallery" uses a plain file input (opens Photos).
  // No getUserMedia — that needs HTTPS and broke on http/LAN ("Camera unavailable").
  const cameraInput = $("#cameraInput"), galleryInput = $("#galleryInput"), canvas = $("#captureCanvas");
  let currentResult = null;

  function stopCamera() { /* no live stream anymore — kept so showView() can call it safely */ }

  function downscale(source, w0, h0) {
    // Cap the longest edge — smaller upload + fewer vision tiles (cost) and faster on mobile.
    const maxEdge = 768, scale = Math.min(1, maxEdge / Math.max(w0, h0));
    const w = Math.round(w0 * scale), h = Math.round(h0 * scale);
    canvas.width = w; canvas.height = h;
    canvas.getContext("2d").drawImage(source, 0, 0, w, h);
    return canvas.toDataURL("image/jpeg", 0.8);
  }
  function handlePickedFile(file) {
    if (!file) return;
    const img = new Image(), reader = new FileReader();
    reader.onload = () => { img.onload = () => analyze(downscale(img, img.width, img.height)); img.src = reader.result; };
    reader.readAsDataURL(file);
  }
  cameraInput.addEventListener("change", (e) => { handlePickedFile(e.target.files && e.target.files[0]); e.target.value = ""; });
  galleryInput.addEventListener("change", (e) => { handlePickedFile(e.target.files && e.target.files[0]); e.target.value = ""; });

  const sCapture = $("#scanCapture"), sLoading = $("#scanLoading"), sResult = $("#scanResult"), sError = $("#scanError"), sLocked = $("#scanLocked");
  function scanStage(which) {
    if (sLocked) sLocked.classList.toggle("hidden", which !== "locked");
    sCapture.classList.toggle("hidden", which !== "capture");
    sLoading.classList.toggle("hidden", which !== "loading");
    sResult.classList.toggle("hidden", which !== "result");
    sError.classList.toggle("hidden", which !== "error");
  }
  const loadingMsgs = ["Sending your plate to the AI…", "Detecting ingredients…", "Estimating portions…", "Looking up USDA nutrition…", "Adding up your macros…"];

  async function analyze(dataUrl) {
    scanStage("loading");
    $("#analyzePreview").src = dataUrl;
    let i = 0; const lt = $("#loadingText"); lt.textContent = loadingMsgs[0];
    const cyc = setInterval(() => { i = (i + 1) % loadingMsgs.length; lt.textContent = loadingMsgs[i]; }, 1100);
    try {
      const data = await api("/api/analyze", { method: "POST", body: { image: dataUrl } });
      clearInterval(cyc);
      try { window.dispatchEvent(new Event("caloria:winter-sync")); } catch (_) {}  // auto-complete a Winter Arc scan task
      if (typeof data.scans_used === "number" && user) user.scans_used = data.scans_used;
      if (!data.ingredients || !data.ingredients.length) return scanError("No food detected. Try a clearer, well-lit photo.");
      renderResult(data, dataUrl);
    } catch (err) {
      clearInterval(cyc);
      if (err.status === 402) return scanError(err.message, true);
      if (err.status === 403 && err.data && err.data.needs_verification) { updateVerifyBanner(); return scanError(err.message); }
      if (err.status === 401) { token = null; user = null; localStorage.removeItem(TOKEN_KEY); return route(); }
      scanError(err.message || `Couldn't reach the AI backend at ${API}.`);
    }
  }
  function scanError(msg, upgrade) {
    $("#errorText").textContent = msg;
    $("#errorTitle").textContent = upgrade ? "Subscription required" : "Couldn't analyse that";
    $("#errorUpgradeBtn").classList.toggle("hidden", !upgrade);
    scanStage("error");
  }
  $("#errorRetryBtn").addEventListener("click", () => scanStage("capture"));
  $("#errorUpgradeBtn").addEventListener("click", () => openPaywall("Subscribe to unlock AI food scanning."));
  // AI-lock upgrade CTAs (Scan + Coach) open the existing Caloria Club checkout.
  $("#scanUpgradeBtn") && $("#scanUpgradeBtn").addEventListener("click", () => openPaywall("AI Meal Scan is part of Caloria Premium."));
  $("#coachUpgradeBtn") && $("#coachUpgradeBtn").addEventListener("click", () => openPaywall("AI Coach is part of Caloria Premium."));

  function renderResult(data, dataUrl) {
    currentResult = {
      meal_name: data.meal_name, image: dataUrl, confidence: data.confidence, low_confidence: data.low_confidence,
      ingredients: data.ingredients.map((ing) => {
        const g = ing.grams || 1;
        return {
          name: ing.name, grams: ing.grams, ai_grams: ing.ai_grams, matched: ing.matched, source: ing.source,
          rCal: ing.calories / g, rPro: ing.protein / g, rCarb: ing.carbs / g, rFat: ing.fat / g,
          rFib: ing.fiber / g, rSug: (ing.sugar || 0) / g, rSod: (ing.sodium || 0) / g,
        };
      }),
    };
    $("#resultImage").src = dataUrl;
    $("#resultName").value = data.meal_name;
    const pct = Math.round(data.confidence * 100), badge = $("#confBadge");
    badge.textContent = `${pct}% confident`;
    badge.className = "conf-badge " + (data.confidence >= 0.75 ? "high" : data.confidence >= 0.5 ? "med" : "low");
    $("#lowConfNote").classList.toggle("hidden", !data.low_confidence);
    const warn = $("#warnNote");
    if (data.warning) { warn.textContent = "⚠️ " + data.warning; warn.classList.remove("hidden"); } else warn.classList.add("hidden");

    renderQuality(data.quality);
    renderCraving(data.meal_name);

    const list = $("#ingredientList"); list.innerHTML = "";
    currentResult.ingredients.forEach((ing, idx) => {
      const row = document.createElement("div");
      row.className = "ingredient-row" + (ing.matched ? "" : " unmatched");
      row.innerHTML = `
        <div class="ing-main"><div class="ing-name">${esc(ing.name)}</div>
          <div class="ing-sub">${ing.matched ? esc(ing.source || "matched") : "⚠ no database match"}</div></div>
        <div class="ing-grams"><input type="number" min="0" step="5" value="${Math.round(ing.grams)}" data-idx="${idx}"/><span>g</span></div>
        <div class="ing-cal"><b data-cal="${idx}">${Math.round(ing.grams * ing.rCal)}</b><small>kcal</small></div>`;
      list.appendChild(row);
    });
    $$('#ingredientList input[data-idx]').forEach((inp) => inp.addEventListener("input", onGrams));
    recalc();
    scanStage("result");
  }
  function starString(stars) {
    const s = Math.max(0, Math.min(5, +stars || 0));
    const full = Math.floor(s), half = s - full >= 0.5;
    return "★".repeat(full) + (half ? "⯪" : "") + "☆".repeat(5 - full - (half ? 1 : 0));
  }
  function fillList(ulSel, wrapSel, items) {
    const wrap = $(wrapSel), ul = $(ulSel);
    if (!Array.isArray(items) || !items.length) { wrap.classList.add("hidden"); ul.innerHTML = ""; return; }
    ul.innerHTML = items.map((t) => `<li>${esc(t)}</li>`).join("");
    wrap.classList.remove("hidden");
  }
  async function renderCraving(mealName) {
    const card = $("#cravingCard");
    card.classList.add("hidden");
    if (!mealName) return;
    let c;
    try { c = await api("/api/craving?food=" + encodeURIComponent(mealName)); } catch (_) { return; }
    if (!c || !c.is_craving) return;
    $("#cravingReasons").innerHTML = (c.reasons || []).map((r) => `<li>${esc(r)}</li>`).join("");
    $("#cravingInstead").textContent = c.swap.instead;
    $("#cravingTry").textContent = c.swap.try;
    card.classList.remove("hidden");
  }
  function renderQuality(q) {
    const card = $("#qualityCard");
    if (!q || typeof q.score !== "number") { card.classList.add("hidden"); return; }
    $("#qScore").textContent = q.score.toFixed(1);
    const starsEl = $("#qStars");
    starsEl.textContent = starString(q.stars);
    starsEl.title = `${q.stars}/5`;
    card.dataset.tier = q.score >= 8 ? "high" : q.score >= 5.5 ? "mid" : "low";
    fillList("#qBenefits", "#qBenefitsWrap", q.benefits);
    fillList("#qImprove", "#qImproveWrap", q.improvements);
    fillList("#qRecs", "#qRecsWrap", q.recommendations);
    card.classList.remove("hidden");
  }
  function onGrams(e) {
    const idx = +e.target.dataset.idx, grams = Math.max(0, +e.target.value || 0);
    currentResult.ingredients[idx].grams = grams;
    $(`#ingredientList b[data-cal="${idx}"]`).textContent = Math.round(grams * currentResult.ingredients[idx].rCal);
    recalc();
  }
  function recalc() {
    let cal = 0, p = 0, c = 0, f = 0, fb = 0, sg = 0, sd = 0;
    currentResult.ingredients.forEach((i) => {
      cal += i.grams * i.rCal; p += i.grams * i.rPro; c += i.grams * i.rCarb; f += i.grams * i.rFat;
      fb += i.grams * i.rFib; sg += i.grams * i.rSug; sd += i.grams * i.rSod;
    });
    $("#resCalories").textContent = Math.round(cal);
    $("#sumP").textContent = r1(p); $("#sumC").textContent = r1(c); $("#sumF").textContent = r1(f);
    $("#sumFb").textContent = r1(fb); $("#sumSg").textContent = r1(sg); $("#sumSd").textContent = Math.round(sd);
    currentResult._totals = { calories: Math.round(cal), protein: r1(p), carbs: r1(c), fats: r1(f), fiber: r1(fb), sugar: r1(sg), sodium: Math.round(sd) };
  }
  $("#rescanBtn").addEventListener("click", () => scanStage("capture"));

  $("#addToWallBtn").addEventListener("click", async () => {
    if (!currentResult) return;
    const t = currentResult._totals;
    const meal = { name: $("#resultName").value.trim() || currentResult.meal_name, image: currentResult.image, ...t };
    try { await api("/api/meals", { method: "POST", body: { meal } }); } catch (_) {}
    const corrections = currentResult.ingredients
      .filter((i) => Math.round(i.grams) !== Math.round(i.ai_grams) && i.ai_grams > 0)
      .map((i) => ({ name: i.name, predicted_grams: i.ai_grams, corrected_grams: i.grams }));
    if (corrections.length) { api("/api/correct", { method: "POST", body: { corrections } }).catch(() => {}); }
    toast(corrections.length ? `Saved 💗 — learned from ${corrections.length} correction(s)` : "Saved to your day 💗");
    currentResult = null; scanStage("capture"); showView("dashboard");
  });

  /* ===================== meal plan ===================== */
  let activeModes = [];
  $$("#dietModes .mode-chip").forEach((chip) => chip.addEventListener("click", () => {
    if (user.plan !== "premium") { return openPaywall("Diet modes are a Premium feature."); }
    chip.classList.toggle("active");
    activeModes = $$("#dietModes .mode-chip.active").map((c) => c.dataset.mode);
  }));

  function refreshPlanGate() {
    const locked = user && user.plan !== "premium";
    $("#planPremiumNote").classList.toggle("hidden", !locked);
    $$("#dietModes .mode-chip").forEach((c) => c.classList.toggle("locked", locked));
  }

  $("#genPlanBtn").addEventListener("click", async () => {
    $("#planLoading").classList.remove("hidden");
    $("#planMeals").innerHTML = ""; $("#planTargets").classList.add("hidden"); $("#shoppingList").classList.add("hidden");
    try {
      const plan = await api("/api/mealplan", { method: "POST", body: { modes: activeModes } });
      renderPlan(plan);
    } catch (err) {
      if (err.data && err.data.needs_onboarding) { showView("onboard"); return; }
      toast(err.message);
    } finally { $("#planLoading").classList.add("hidden"); }
  });

  function renderPlan(plan) {
    const t = plan.targets;
    const pt = $("#planTargets");
    pt.innerHTML = `
      <div><b>${t.calories}</b><span>kcal</span></div>
      <div><b>${t.protein}g</b><span>Protein</span></div>
      <div><b>${t.carbs}g</b><span>Carbs</span></div>
      <div><b>${t.fat}g</b><span>Fat</span></div>`;
    pt.classList.remove("hidden");

    const wrap = $("#planMeals"); wrap.innerHTML = "";
    plan.meals.forEach((m, idx) => wrap.appendChild(mealCard(m, idx, plan.images_enabled)));

    const sl = $("#shoppingList");
    if (plan.shopping_list && plan.shopping_list.length) {
      sl.innerHTML = `<h3>🛒 Shopping list</h3><ul>${plan.shopping_list.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
      sl.classList.remove("hidden");
    } else sl.classList.add("hidden");
  }

  function mealCard(m, idx, imagesEnabled) {
    const card = document.createElement("div");
    card.className = "meal-card";
    const emoji = foodEmoji(m.title + " " + m.slot);
    const photo = foodPhoto(m.title);
    // Serving / portion info from the recipe's total ingredient weight.
    const grams = (m.ingredients || []).reduce((a, i) => a + (i.grams || 0), 0);
    const serving = `🍽️ 1 serving${grams ? ` · ~${grams}g` : ""}`;
    card.innerHTML = `
      <div class="mc-photo" style="background-image:url('${photo}');background-size:cover;background-position:center">
        <span class="mc-slot">${esc(m.slot)}</span>
        <div class="mc-actions">
          <button class="mc-act" data-regen="${idx}" title="Regenerate">🔄</button>
        </div>
        ${photo ? "" : `<span>${emoji}</span>`}
      </div>
      <div class="mc-body">
        <h3>${esc(m.title)}</h3>
        <p class="mc-desc">${esc(m.description || "")}</p>
        <div class="mc-serving">${serving}</div>
        <div class="mc-macros">
          <span><b>${m.calories}</b> kcal</span><span><b>${m.protein}g</b> P</span>
          <span><b>${m.carbs}g</b> C</span><span><b>${m.fat}g</b> F</span><span><b>${m.fiber}g</b> Fb</span>
        </div>
        <button class="mc-toggle" data-toggle="${idx}">View recipe ▾</button>
        <div class="mc-detail hidden" data-detail="${idx}">
          <h5>Ingredients</h5><ul>${(m.ingredients || []).map((i) => `<li>• ${esc(i.item)} — ${i.grams}g</li>`).join("")}</ul>
          <h5>Preparation</h5><ol>${(m.steps || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ol>
        </div>
      </div>`;
    card.querySelector(`[data-toggle="${idx}"]`).addEventListener("click", (e) => {
      const d = card.querySelector(`[data-detail="${idx}"]`);
      d.classList.toggle("hidden");
      e.target.textContent = d.classList.contains("hidden") ? "View recipe ▾" : "Hide recipe ▴";
    });
    card.querySelector(`[data-regen="${idx}"]`).addEventListener("click", () => regenMeal(m, card));
    return card;
  }

  async function regenMeal(m, card) {
    if (user.plan !== "premium") { return openPaywall("Swapping & regenerating meals is Premium."); }
    card.style.opacity = ".5";
    try {
      const res = await api("/api/mealplan/meal", { method: "POST", body: { slot: m.slot, target_calories: m.calories, modes: activeModes, avoid: m.title } });
      const fresh = mealCard(res.meal, 0, cfg.images_enabled);
      // preserve regen handler index by re-binding via replace
      card.replaceWith(fresh);
    } catch (err) { card.style.opacity = "1"; toast(err.message); }
  }

  /* ---------- curated food photography (fallback when AI images are off) ---------- */
  const PHOTOS = [
    ["oat|porridge|overnight|buckwheat|grechka|kasha", "photo-1517673400267-0251440c45dc"],
    ["yogurt|parfait|berries|granola|tvorog|cottage|kefir|cheesecake|chia|pudding", "photo-1488477181946-6428a0291777"],
    ["syrniki|pancake|oladyi|blini|draniki|waffle|french toast", "photo-1528207776546-365bb710ee93"],
    ["egg|omelet|scrambl|avocado toast", "photo-1525351484163-7529414344d8"],
    ["pancake|waffle|french toast", "photo-1528207776546-365bb710ee93"],
    ["smoothie|shake|protein drink", "photo-1505252585461-04db1eb84625"],
    ["salad|greens|bowl", "photo-1512621776951-a57141f2eefd"],
    ["chicken|grilled|breast", "photo-1604908176997-125f25cc6f3d"],
    ["salmon|fish|tuna", "photo-1467003909585-2f8a72700288"],
    ["rice|stir fry|noodle|asian", "photo-1512058564366-18510be2db19"],
    ["pasta|spaghetti", "photo-1521389508051-d7ffb5dc8d57"],
    ["wrap|burrito|sandwich", "photo-1626700051175-6818013e1d4f"],
    ["soup|stew|curry", "photo-1547592180-85f173990554"],
    ["steak|beef|meat", "photo-1432139509613-5c4255815697"],
    ["tofu|vegan|veggie|vegetable", "photo-1512003867696-6d5ce6835040"],
    ["snack|nuts|fruit|apple", "photo-1490474418585-ba9bad8fd0ea"],
  ];
  // Exact-title overrides — real uploaded photos for specific meals.
  const MEAL_IMAGES = {
    "buckwheat porridge": "assets/meals/buckwheat-porridge.jpg",
    "protein syrniki": "assets/meals/protein-syrniki.jpg",
    "kefir & berry smoothie": "assets/meals/kefir-berry-smoothie.jpg",
    "protein syrniki bites": "assets/meals/protein-syrniki-bites.jpg",
    "tvorog with berries": "assets/meals/tvorog-with-berries.jpg",
    "dark chocolate & almonds": "assets/meals/dark-chocolate-almonds.jpg",
    "light borscht with beans": "assets/meals/light-borscht-beans.jpg",
    "turkey meatballs & buckwheat": "assets/meals/turkey-meatballs-buckwheat.jpg",
    "shrimp veg stir-fry": "assets/meals/shrimp-veg-stir-fry.jpg",
    "cottage cheese zapekanka": "assets/meals/cottage-cheese-zapekanka.jpg",
    "boiled eggs & cucumber": "assets/meals/boiled-eggs-cucumber.jpg",
    // --- audit corrections: meals that previously showed a random or wrong-category
    //     photo are pinned to a verified, correct-category food image. ---
    "chicken & vegetable soup": "assets/meals/chicken-vegetable-soup.jpg",
    "lentil & veg stew": "https://images.unsplash.com/photo-1512003867696-6d5ce6835040?auto=format&fit=crop&w=640&q=70",
    "baked cod & roasted veg": "https://images.unsplash.com/photo-1467003909585-2f8a72700288?auto=format&fit=crop&w=640&q=70",
    "hummus & veggie sticks": "assets/meals/hummus-veggie-sticks.jpg",
    "cottage cheese tartine": "assets/meals/cottage-cheese-tartine.jpg",
    "high-protein rye toast": "https://images.unsplash.com/photo-1525351484163-7529414344d8?auto=format&fit=crop&w=640&q=70",
    "rice cakes & nut butter": "assets/meals/rice-cakes-nut-butter.jpg",
    "roasted chickpeas": "assets/meals/roasted-chickpeas.jpg",
    "edamame": "assets/meals/edamame.jpg",
    "vinegret with chickpeas": "assets/meals/vinegret-chickpeas.jpg",
    "eggplant & chickpea bake": "assets/meals/eggplant-chickpea-bake.jpg",
    "buckwheat & chicken bowl": "assets/meals/buckwheat-chicken-bowl.jpg",
    "chicken plov (light)": "assets/meals/chicken-plov-light.jpg",
    "tofu teriyaki rice bowl": "https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=640&q=70",
    "stuffed peppers": "assets/meals/stuffed-peppers.jpg",
    "light golubtsy": "assets/meals/light-golubtsy.jpg",
    "no-bake protein cheesecake cup": "assets/meals/no-bake-protein-cheesecake-cup.jpg",
    "egg white veggie omelette": "assets/meals/egg-white-veggie-omelette.jpg",
    "shrimp & quinoa salad": "assets/meals/shrimp-quinoa-salad.jpg",
    "apple & almond butter": "assets/meals/apple-almond-butter.jpg",
    "baked draniki & salmon": "assets/meals/baked-draniki-salmon.jpg",
    "tofu veggie scramble": "assets/meals/tofu-veggie-scramble.jpg",
    "veggie chili & rice": "assets/meals/veggie-chili-rice.jpg",
    "tuna & white bean salad": "assets/meals/tuna-white-bean-salad.jpg",
    "salmon & greens salad": "assets/meals/salmon-greens-salad.jpg",
    "baked salmon & asparagus": "assets/meals/baked-salmon-asparagus.jpg",
    "tvorog breakfast bowl": "assets/meals/tvorog-breakfast-bowl.jpg",
    "creamy chicken & broccoli pasta": "assets/meals/creamy-chicken-broccoli-pasta.jpg",
    "apple crumble yogurt bowl": "assets/meals/apple-crumble-yogurt-bowl.jpg",
    "chicken soup": "assets/meals/chicken-soup.jpg",
  };
  function foodPhoto(title) {
    const t = (title || "").toLowerCase();
    if (MEAL_IMAGES[t]) return MEAL_IMAGES[t];   // uploaded photo wins
    for (const [kw, id] of PHOTOS) { if (new RegExp(kw).test(t)) return unsplash(id); }
    return unsplash(PHOTOS[(hash(t) % PHOTOS.length)][1]);
  }
  const unsplash = (id) => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=640&q=70`;
  function foodEmoji(t) { t = (t || "").toLowerCase();
    if (/salad|greens/.test(t)) return "🥗"; if (/chicken/.test(t)) return "🍗";
    if (/salmon|fish/.test(t)) return "🐟"; if (/smoothie|shake/.test(t)) return "🥤";
    if (/egg|omelet/.test(t)) return "🍳"; if (/oat|porridge/.test(t)) return "🥣";
    if (/pasta/.test(t)) return "🍝"; if (/rice|bowl/.test(t)) return "🍚"; return "🍽️"; }
  function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h; }

  /* ===================== workout generator ===================== */
  let workoutCategory = "glutes";
  // Single-select: exactly one category can be active at a time.
  $$("#categoryChips .focus-chip").forEach((chip) => chip.addEventListener("click", () => {
    $$("#categoryChips .focus-chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    workoutCategory = chip.dataset.cat;
  }));

  function refreshWorkoutGate() {
    $("#workoutPremiumNote").classList.toggle("hidden", !(user && user.plan !== "premium"));
  }

  // Load the user's ONE active workout (if any) + completed history when the view opens.
  // ---- Custom dropdown: replaces the native <select> popup (which opens iOS's
  // oversized system picker) with a premium in-page menu, while keeping the real
  // <select> as the hidden source of truth so all existing logic (reading .value)
  // and options keep working. Accessible + iOS-safe (pointerdown close).
  const _CSEL_CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
  const _CSEL_TICK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12.5l5 5 10-11"/></svg>';
  function enhanceSelect(sel) {
    if (!sel || sel.dataset.csel === "1") return;
    sel.dataset.csel = "1";
    const wrap = document.createElement("div"); wrap.className = "cselect";
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);  // keep the native select (visually hidden) as value source
    const trigger = document.createElement("button");
    trigger.type = "button"; trigger.className = "cselect-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.innerHTML = `<span class="cselect-label"></span><span class="cselect-chev">${_CSEL_CHEV}</span>`;
    wrap.appendChild(trigger);
    const label = trigger.querySelector(".cselect-label");
    const sync = () => { const o = sel.options[sel.selectedIndex]; label.textContent = o ? o.textContent : ""; };
    sync();
    let menu = null;
    function close() {
      if (!menu) return;
      const m = menu; menu = null;
      m.classList.remove("open"); trigger.classList.remove("cselect-open");
      document.removeEventListener("pointerdown", onDoc, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      setTimeout(() => m.remove(), 200);
    }
    function onDoc(e) { if (menu && !menu.contains(e.target) && !trigger.contains(e.target)) close(); }
    function open() {
      if (menu) { close(); return; }
      menu = document.createElement("div"); menu.className = "cselect-menu";
      menu.setAttribute("role", "listbox");
      Array.from(sel.options).forEach((o, i) => {
        const it = document.createElement("button");
        it.type = "button";
        it.className = "cselect-opt" + (i === sel.selectedIndex ? " sel" : "") + (o.disabled ? " cselect-opt-dis" : "");
        it.setAttribute("role", "option");
        it.innerHTML = `<span>${esc(o.textContent)}</span><span class="cselect-tick">${_CSEL_TICK}</span>`;
        if (o.disabled) {
          it.disabled = true;  // placeholder (e.g. "Select your year") — not pickable
        } else {
          it.addEventListener("click", () => {
            sel.selectedIndex = i;
            sel.dispatchEvent(new Event("change", { bubbles: true }));
            sync(); close();
          });
        }
        menu.appendChild(it);
      });
      document.body.appendChild(menu);
      const r = trigger.getBoundingClientRect();
      menu.style.left = `${Math.round(r.left)}px`;
      menu.style.width = `${Math.round(r.width)}px`;
      const below = r.bottom + 6;
      menu.style.top = (below + menu.offsetHeight > window.innerHeight - 12)
        ? `${Math.round(Math.max(8, r.top - menu.offsetHeight - 6))}px`
        : `${Math.round(below)}px`;
      requestAnimationFrame(() => menu.classList.add("open"));
      trigger.classList.add("cselect-open");
      document.addEventListener("pointerdown", onDoc, true);
      window.addEventListener("scroll", close, true);
      window.addEventListener("resize", close);
    }
    trigger.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); open(); });
    sel.addEventListener("change", sync);
  }
  function enhanceSelects(root) {
    // Every native <select> app-wide becomes the custom dropdown — EXCEPT the
    // hidden/legacy currency chooser (.cur-select), which isn't shown to users.
    (root || document).querySelectorAll("select:not(.cur-select)").forEach(enhanceSelect);
  }

  async function loadWorkout() {
    try { enhanceSelects(); } catch (e) { /* non-fatal */ }
    try {
      const [act, hist] = await Promise.all([
        api("/api/workout/active"),
        api("/api/workout/history"),
      ]);
      if (act.plan) renderWorkout(act.plan);
      else showPicker();
      renderHistory(hist.history || []);
    } catch (err) {
      if (err.status === 402) { showPicker(); }
    }
  }

  function showPicker() {
    $("#workoutResult").innerHTML = "";
    $("#workoutPicker").classList.remove("hidden");
  }

  $("#genWorkoutBtn").addEventListener("click", async () => {
    $("#workoutLoading").classList.remove("hidden");
    $("#workoutResult").innerHTML = "";
    const body = {
      category: workoutCategory,
      goal: $("#woGoal") ? $("#woGoal").value : undefined,
      equipment: $("#woEquip") ? $("#woEquip").value : undefined,
      duration: $("#woDuration") ? +$("#woDuration").value : undefined,
      level: $("#woLevel") ? $("#woLevel").value : undefined,
    };
    try {
      const res = await api("/api/workout", { method: "POST", body });
      renderWorkout(res.plan);
    } catch (err) {
      if (err.status === 402) openPaywall(err.message);
      else toast(err.message);
    } finally { $("#workoutLoading").classList.add("hidden"); }
  });

  // Renders exactly ONE active workout: title, exercises, sets/reps/instructions,
  // and the single completion button. Hides the category picker while active.
  function renderWorkout(plan) {
    $("#workoutPicker").classList.add("hidden");
    const wrap = $("#workoutResult"); wrap.innerHTML = "";
    const head = document.createElement("div");
    head.className = "workout-plan-head";
    head.innerHTML = `<h3>${esc(plan.title)}</h3><p>${esc(plan.summary || "")}</p>
      <span class="wo-meta">~${plan.duration_min} min · ${(plan.exercises || []).length} exercises</span>`;
    wrap.appendChild(head);

    const card = document.createElement("div");
    card.className = "day-card";
    card.innerHTML = `<div class="ex-list"></div>`;
    const list = card.querySelector(".ex-list");
    (plan.exercises || []).forEach((ex, i) => list.appendChild(exerciseRow(ex, plan.focus, i)));
    wrap.appendChild(card);

    // honest completion signal — one tap confirms a real workout (feeds streak,
    // achievements, quest, Sunday Reset), then moves it to history.
    const done = document.createElement("button");
    done.className = "btn btn-primary btn-block wo-complete-btn";
    done.innerHTML = "💪 I completed this workout";
    done.addEventListener("click", async () => {
      done.disabled = true;
      try {
        await api("/api/workout/complete", { method: "POST", body: {} });
        toast("Workout completed 💪 — it counts toward your streak.");
        showPicker();                         // no active workout until they generate a new one
        const h = await api("/api/workout/history");
        renderHistory(h.history || []);
        loadNotifications();                  // surface any new achievement/streak notification
      } catch (e) { done.disabled = false; toast(e.message || "Couldn't log that — try again."); }
    });
    wrap.appendChild(done);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const CAT_LABEL = {
    glutes: "🍑 Glutes", full_body: "🏋️ Full Body", upper_body: "💪 Upper Body",
    lower_body: "🦵 Lower Body", abs_core: "🔥 Abs & Core", cardio: "🏃‍♀️ Cardio",
    home: "🏠 Home Workout",
  };
  function renderHistory(items) {
    const block = $("#workoutHistoryBlock"), wrap = $("#workoutHistory");
    if (!items.length) { block.classList.add("hidden"); wrap.innerHTML = ""; return; }
    block.classList.remove("hidden");
    wrap.innerHTML = items.map((h) => {
      const when = (h.completed_at || "").slice(0, 10);
      return `<div class="wh-row"><span class="wh-cat">${esc(CAT_LABEL[h.category] || h.title || "Workout")}</span>
        <span class="wh-date">✅ ${esc(when)}</span></div>`;
    }).join("");
  }

  function exerciseRow(ex, focus, idx) {
    const row = document.createElement("div");
    row.className = "ex";
    const visual = ex.image || exerciseEmoji((ex.target_muscles || []).join(" ") + " " + ex.name + " " + focus);
    const id = `ex${Date.now()}_${idx}`;
    row.innerHTML = `
      <div class="ex-visual"><div><span>${visual}</span><small>${esc(ex.difficulty || "")}</small></div></div>
      <div class="ex-body">
        <h5>${esc(ex.name)}</h5>
        <div class="ex-stats">
          <span class="ex-stat"><b>${ex.sets}</b> sets</span>
          <span class="ex-stat"><b>${esc(ex.reps)}</b> reps</span>
          <span class="ex-stat">rest <b>${esc(ex.rest)}</b></span>
        </div>
        <p class="ex-instr">${esc(ex.instructions)}</p>
        ${ex.target_muscles && ex.target_muscles.length ? `<div class="ex-muscles">🎯 ${ex.target_muscles.map(esc).join(" · ")}</div>` : ""}
        <button class="ex-more" data-more="${id}">Benefits &amp; mistakes ▾</button>
        <div class="ex-detail hidden" data-detail="${id}">
          ${ex.beginner ? `<div class="row"><b>Beginner version</b><span class="ex-beg">${esc(ex.beginner)}</span></div>` : ""}
          ${ex.advanced ? `<div class="row"><b>Advanced version</b><span class="ex-adv">${esc(ex.advanced)}</span></div>` : ""}
          ${ex.benefits && ex.benefits.length ? `<div class="row"><b>Benefits</b><ul>${ex.benefits.map((m) => `<li class="ex-beg">✓ ${esc(m)}</li>`).join("")}</ul></div>` : ""}
          ${ex.common_mistakes && ex.common_mistakes.length ? `<div class="row"><b>Common mistakes</b><ul>${ex.common_mistakes.map((m) => `<li>✗ ${esc(m)}</li>`).join("")}</ul></div>` : ""}
        </div>
      </div>`;
    row.querySelector(`[data-more="${id}"]`).addEventListener("click", (e) => {
      const d = row.querySelector(`[data-detail="${id}"]`);
      d.classList.toggle("hidden");
      e.target.textContent = d.classList.contains("hidden") ? "Benefits & mistakes ▾" : "Benefits & mistakes ▴";
    });
    return row;
  }

  function exerciseEmoji(t) {
    t = (t || "").toLowerCase();
    if (/glute|hip|squat|lunge|bridge|thrust/.test(t)) return "🍑";
    if (/quad|hamstring|calf|leg/.test(t)) return "🦵";
    if (/ab|core|plank|oblique/.test(t)) return "🔥";
    if (/chest|push|bench|tricep|bicep|arm|shoulder|press/.test(t)) return "💪";
    if (/back|row|pull|lat/.test(t)) return "🏋️";
    if (/cardio|jump|burpee|run/.test(t)) return "⚡";
    return "🤸";
  }

  /* ===================== AI coach chat ===================== */
  let coachLoaded = false;

  async function openCoach() {
    // AI Coach is Premium-only. Starter members have app access (plan reported as
    // "premium" for basic gates) but no AI, so gate on has_ai, not plan.
    const locked = user && !user.has_ai;
    $("#coachLocked").classList.toggle("hidden", !locked);
    $("#coachChat").classList.toggle("hidden", locked);
    if (locked || coachLoaded) return;
    coachLoaded = true;
    try {
      const res = await api("/api/coach/history");
      ($("#chatLog").innerHTML = "");
      if (res.messages && res.messages.length) res.messages.forEach((m) => addBubble(m.role === "user" ? "user" : "coach", m.content, m.image));
      else chatEmpty();
    } catch (_) { chatEmpty(); }
  }
  function chatEmpty() {
    $("#chatLog").innerHTML = `<div class="chat-empty"><span>💬</span>Hi, I'm your Supermodel Wellness Coach! Ask me anything — nutrition, habits, training, digestion, travel wellness, or just say hi.</div>`;
  }
  function addBubble(who, text, image) {
    const empty = $("#chatLog .chat-empty"); if (empty) empty.remove();
    const b = document.createElement("div");
    b.className = "bubble " + who;
    if (text) b.textContent = text;
    if (image) { const im = document.createElement("img"); im.className = "chat-photo"; im.src = image; im.alt = "Shared photo"; b.appendChild(im); }
    $("#chatLog").appendChild(b);
    $("#chatLog").scrollTop = $("#chatLog").scrollHeight;
    return b;
  }

  // ---- photo attachment (client-side resize to 768px + JPEG, strips EXIF) ----
  let coachPendingImage = null;
  const COACH_MAX_UPLOAD_MB = 10;
  function compressCoachImage(file) {
    return new Promise((resolve, reject) => {
      if (!/^image\/(jpe?g|png|webp)$/i.test(file.type)) return reject(new Error("Please choose a JPEG, PNG or WebP image."));
      if (file.size > COACH_MAX_UPLOAD_MB * 1024 * 1024) return reject(new Error("That image is too large (max " + COACH_MAX_UPLOAD_MB + " MB)."));
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const max = 768;
        let w = img.naturalWidth, h = img.naturalHeight;
        if (Math.max(w, h) > max) { const s = max / Math.max(w, h); w = Math.round(w * s); h = Math.round(h * s); }
        const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", 0.72));   // re-encoded, metadata dropped
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That image couldn't be read.")); };
      img.src = url;
    });
  }
  function clearCoachImage() {
    coachPendingImage = null;
    $("#chatImgPreview").classList.add("hidden");
    $("#chatImgThumb").src = "";
    $("#chatImgInput").value = "";
  }
  $("#chatAttach").addEventListener("click", () => $("#chatImgInput").click());
  $("#chatImgInput").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0]; if (!file) return;
    try {
      coachPendingImage = await compressCoachImage(file);
      $("#chatImgThumb").src = coachPendingImage;
      $("#chatImgPreview").classList.remove("hidden");
    } catch (err) { clearCoachImage(); toast(err.message || "Couldn't use that image."); }
  });
  $("#chatImgRemove").addEventListener("click", clearCoachImage);

  $$("#chatSuggestions button").forEach((b) => b.addEventListener("click", () => sendCoach(b.dataset.suggest)));
  $("#chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("#chatInput").value.trim();
    if (v || coachPendingImage) sendCoach(v, coachPendingImage);
  });

  let coachSending = false;
  async function sendCoach(message, image) {
    if (coachSending) return;            // prevent duplicate sends / double AI calls
    coachSending = true;
    $("#chatInput").value = "";
    const sentImage = image || null;
    clearCoachImage();
    addBubble("user", message, sentImage);
    const typing = addBubble("coach typing", sentImage ? "Coach is looking at your photo…" : "Coach is typing…");
    try {
      const body = { message };
      if (sentImage) body.image = sentImage;
      const res = await api("/api/coach", { method: "POST", body });
      typing.remove();
      addBubble("coach", res.reply);
      try { window.dispatchEvent(new Event("caloria:winter-sync")); } catch (_) {}  // auto-complete a Winter Arc coach task
    } catch (err) {
      typing.remove();
      if (err.status === 402) { addBubble("coach", "💗 " + (err.message || "AI Coach Chat is part of Caloria Premium.")); openPaywall(err.message || "AI Coach Chat is part of Caloria Premium ($19.99/mo)."); }
      else if (err.status === 403 && err.data && err.data.needs_verification) { updateVerifyBanner(); addBubble("coach", err.message); }
      else if (err.status === 400) addBubble("coach", "⚠️ " + (err.message || "That image couldn't be used. Please try another."));
      else if (err.status === 503) addBubble("coach", err.message || "This feature is temporarily unavailable. Please try again shortly.");
      else addBubble("coach", "⚠️ " + (err.message || "Something went wrong."));
    } finally { coachSending = false; }
  }

  /* ===================== account / billing ===================== */
  function renderAccount() {
    if (!user) return;
    $("#acctEmail").textContent = user.email;
    $("#acctPlan").textContent = user.tier === "premium" ? "Premium ✨" : user.tier === "starter" ? "Starter" : "None";
    const fr = $("#acctFounderRow");
    if (fr) fr.classList.toggle("hidden", !user.founding_member);
    $("#acctScans").textContent = user.scans_used;
    const premium = user.plan === "premium";
    $("#upgradeCard").classList.toggle("hidden", premium);
    $("#subCard").classList.toggle("hidden", !premium);
    if (premium) loadSubscription();
    refreshPlanGate();
    if (!cfg.stripe_configured) $("#checkoutNote").textContent = "Payments are temporarily unavailable. Please try again soon.";
    // show current profile picture + wire the editor (opens Club → My Profile)
    api("/api/community/profile").then((d) => {
      const av = $("#acctAvatar"); if (av && d.profile) av.innerHTML = avatarInner(d.profile);
    }).catch(() => {});
    const ep = $("#acctEditPic");
    if (ep) ep.onclick = () => { showView("club"); setClubPane("profile"); };
  }

  // Surface a checkout problem loudly — a persistent line on the gate AND a toast,
  // never a silent no-op. (Root-caused: the button/endpoint work; failures only
  // happen when Stripe can't complete, so make that impossible to miss.)
  function checkoutError(msg) {
    console.error("[caloria] checkout could not start:", msg);
    const note = $("#sgNote");
    if (note) { note.textContent = msg; note.classList.add("checkout-error"); }
    toast(msg);
  }

  // Guard against overlapping checkout requests from ANY of the checkout buttons
  // (landing, gate, paywall). Combined with per-button disabling and the backend's
  // session reuse, one user action can only ever create one Checkout Session.
  let checkoutInFlight = false;
  async function startCheckout(btn, overrideInterval) {
    if (checkoutInFlight) return;
    checkoutInFlight = true;
    // Lucky Wheel: if the visitor won a promotional offer, force the WON plan and
    // attach the redemption id so the backend applies the one-time discount (and no
    // trial). The backend RE-VALIDATES it; if it's no longer valid it returns
    // promo_invalid and we transparently retry at the regular price.
    const wheelPromo = readWheelRedemption();
    const interval = overrideInterval || (wheelPromo && wheelPromo.prize) || billingInterval;
    const redemptionId = (!overrideInterval && wheelPromo) ? wheelPromo.redemption_id : null;
    if (btn) { btn.disabled = true; btn.dataset.prev = btn.textContent; btn.textContent = "Opening secure checkout…"; }
    const note = $("#sgNote"); if (note) note.classList.remove("checkout-error");
    const reenable = () => { checkoutInFlight = false; if (btn) { btn.disabled = false; if (btn.dataset.prev) btn.textContent = btn.dataset.prev; } };

    // ---- NATIVE APP: Apple In-App Purchase via RevenueCat (never web Stripe) ----
    // Apple/Google require IAP for in-app digital subscriptions, so inside the
    // native app we route to RevenueCat instead of Stripe Checkout. The website
    // path below is completely unchanged.
    if (window.CaloriaIAP && window.CaloriaIAP.isEnabled) {
      if (btn) btn.textContent = "Contacting the App Store…";
      try {
        const ok = await window.CaloriaIAP.purchase(billingInterval);
        if (ok) {
          // Immediate unlock: have the backend verify with RevenueCat, then refresh.
          try { user = (await api("/api/iap/sync", { method: "POST", body: {} })).user; }
          catch (_) { try { user = (await api("/api/me")).user; } catch (__) {} }
          toast("Welcome to Caloria 💗");
          route(); updateVerifyBanner();
        }
        reenable();
        return;
      } catch (err) {
        checkoutError((err && err.message) || "The purchase couldn't be completed.");
        reenable();
        return;
      }
    }
    // Native app but IAP not configured yet: do NOT fall back to web Stripe
    // (that would risk App Store rejection). Fail clearly instead.
    if (window.CaloriaNative && window.CaloriaNative.isNative) {
      checkoutError("In-app purchases aren't available right now. Please update the app or try again later.");
      reenable();
      return;
    }

    // Meta Pixel: InitiateCheckout (web/Stripe path only — the native IAP path
    // above never reaches here). Persist the chosen plan so the Purchase event,
    // fired after the Stripe redirect reloads the page, reports the exact value.
    try {
      const _v = planValue(interval);
      localStorage.setItem("caloria.pendingCheckout", JSON.stringify({ interval: interval, value: _v, currency: "USD" }));
      if (window.CaloriaPixel) CaloriaPixel.initiateCheckout(interval, _v, "USD");
    } catch (_) {}

    try {
      const body = redemptionId ? { interval, redemption_id: redemptionId } : { interval };
      const res = await api("/api/billing/checkout", { method: "POST", body });
      // On success we navigate away — deliberately leave the button disabled and the
      // in-flight lock set so nothing can fire a second request during the redirect.
      if (res && res.url) { window.location.href = res.url; return; }
      checkoutError("Couldn't start checkout — please try again in a moment.");
      reenable();
    } catch (err) {
      // The won offer is no longer valid (expired / already used / not a new
      // customer): drop it and retry once at the regular price so the sale isn't lost.
      if (err && err.data && err.data.promo_invalid) {
        clearWheelRedemption();
        try {
          const res2 = await api("/api/billing/checkout", {
            method: "POST", body: { interval: overrideInterval || billingInterval } });
          if (res2 && res2.url) { window.location.href = res2.url; return; }
        } catch (_) {}
        checkoutError("That offer has expired — please choose a plan to continue.");
        reenable(); return;
      }
      if (err && err.status === 403) { reenable(); if (user) openVerify(user.email); return; }   // needs verification
      if (err && /not configured/i.test(err.message || "")) checkoutError("Payments aren't live yet. Please try again shortly.");
      else if (err && (err.message === "Failed to fetch" || err.name === "TypeError")) checkoutError("Couldn't reach the payment server. Check your connection and try again.");
      else checkoutError((err && err.message) || "Couldn't start checkout — please try again.");
      reenable();
    }
  }
  $("#checkoutBtn").addEventListener("click", (e) => startCheckout(e.currentTarget));

  // Mandatory subscription gate (shown after login until the user subscribes).
  const sgCheckout = $("#sgCheckout");
  if (sgCheckout) sgCheckout.addEventListener("click", (e) => {
    if (user && user.needs_verification) { openVerify(user.email); return; }  // verify before paying
    startCheckout(e.currentTarget);
  });
  const sgLogout = $("#sgLogout");
  if (sgLogout) sgLogout.addEventListener("click", doLogout);

  // Native In-App Purchase: "Restore purchases" (Apple requirement). On the web
  // #sgRestore is hidden and this listener never fires.
  const sgRestore = $("#sgRestore");
  if (sgRestore) sgRestore.addEventListener("click", async () => {
    if (!(window.CaloriaIAP && window.CaloriaIAP.isEnabled)) return;
    sgRestore.disabled = true; const prev = sgRestore.textContent; sgRestore.textContent = "Restoring…";
    try {
      const restored = await window.CaloriaIAP.restore();
      if (restored) {
        try { user = (await api("/api/iap/sync", { method: "POST", body: {} })).user; }
        catch (_) { try { user = (await api("/api/me")).user; } catch (__) {} }
        toast("Subscription restored 💗"); route(); updateVerifyBanner();
      } else {
        toast("No previous purchase found on this Apple ID.");
      }
    } catch (_) { toast("Couldn't restore purchases. Please try again."); }
    finally { sgRestore.disabled = false; sgRestore.textContent = prev; }
  });

  /* ===================== paywall (conversion) ===================== */
  const paywall = $("#paywallModal");
  function openPaywall(reason) {
    // Only true Premium members skip the paywall. Starter members report
    // plan="premium" for basic access but still see the AI upsell here.
    if (user && user.tier === "premium") return;
    $("#paywallReason").textContent = reason || "Go unlimited and get the full platform.";
    applyPricing();
    paywall.classList.add("show");
  }
  function closePaywall() {
    paywall.classList.remove("show");
    // Unified model: a logged-in, non-subscribed user dismissing the STANDARD paywall
    // arms the Lucky Wheel (retention offer). Record it on the account (survives
    // reinstall / another device) and notify the wheel module to re-check its gate.
    if (token && !hasAccess()) {
      api("/api/app/paywall-dismissed", { method: "POST", body: {} }).catch(() => {});
      try { document.dispatchEvent(new CustomEvent("caloria:paywall-dismissed")); } catch (_) {}
    }
  }
  $("#paywallClose").addEventListener("click", closePaywall);
  paywall.addEventListener("click", (e) => { if (e.target === paywall) closePaywall(); });
  $("#paywallCheckout").addEventListener("click", (e) => startCheckout(e.currentTarget));
  $("#dashUpgrade").addEventListener("click", () => openPaywall("Subscribe to unlock the full platform."));

  /* ---------- subscription management ---------- */
  async function loadSubscription() {
    try {
      const s = await api("/api/billing/status");
      $("#subPlan").textContent = s.manual ? "Premium (complimentary)" : "Premium";
      const statusMap = { active: "Active", trialing: "Trial", past_due: "Payment due", canceled: "Cancelled", manual: "Active" };
      $("#subStatus").textContent = statusMap[s.status] || s.status || "Active";
      $("#subRenewal").textContent = s.cancel_at_period_end ? "Cancels at period end" : s.manual ? "Complimentary — no billing" : "Renews automatically";
      $("#subNextDate").textContent = s.current_period_end
        ? new Date(s.current_period_end * 1000).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) : "—";
      $("#manageSubBtn").classList.toggle("hidden", s.manual);
      $("#subNote").textContent = s.cancel_at_period_end
        ? "Your subscription is set to cancel — access continues until the next billing date." : "";
    } catch (_) {}
  }
  $("#manageSubBtn").addEventListener("click", async () => {
    try { const r = await api("/api/billing/portal", { method: "POST" }); window.location.href = r.url; }
    catch (e) { $("#subNote").textContent = e.message || "Billing portal is unavailable right now."; }
  });

  /* ---------- account deletion ---------- */
  const deleteModal = $("#deleteModal");
  const closeDelete = () => deleteModal.classList.remove("show");
  $("#deleteAcctBtn").addEventListener("click", () => {
    $("#deleteError").classList.add("hidden");
    $("#deleteConfirmChk").checked = false; $("#deleteConfirm").disabled = true;
    $("#deleteSubNote").textContent = (user && user.plan === "premium")
      ? "You have an active subscription. Deleting your account cancels it immediately and removes your billing record — you will not be charged again." : "";
    deleteModal.classList.add("show");
  });
  $("#deleteClose").addEventListener("click", closeDelete);
  $("#deleteCancel").addEventListener("click", closeDelete);
  deleteModal.addEventListener("click", (e) => { if (e.target === deleteModal) closeDelete(); });
  $("#deleteConfirmChk").addEventListener("change", (e) => { $("#deleteConfirm").disabled = !e.target.checked; });
  $("#deleteConfirm").addEventListener("click", async () => {
    $("#deleteConfirm").disabled = true;
    try {
      await api("/api/me", { method: "DELETE" });
      token = null; user = null; localStorage.removeItem(TOKEN_KEY);
      closeDelete();
      toast("Your account and data have been permanently deleted.");
      route();
    } catch (e) {
      $("#deleteError").textContent = e.message || "Couldn't delete your account. Please try again.";
      $("#deleteError").classList.remove("hidden"); $("#deleteConfirm").disabled = false;
    }
  });

  /* ===================== the club (community) ===================== */
  let clubPane = "feed", composerType = "win", composerImg = null, composerImg2 = null;

  async function loadSocialProof() {
    try {
      const s = await api("/api/community/stats", { auth: false });
      const n = (s.members_display || 12400).toLocaleString();
      $$("[data-proof]").forEach((e) => (e.textContent = `${n} women are currently building their dream body 💫`));
      if ($("#clubProof")) $("#clubProof").textContent = `${n} women are building their dream body — welcome to the Club 👑`;
    } catch (_) {}
  }

  async function loadClub() {
    loadSocialProof();
    setClubPane(clubPane);
  }

  function setClubPane(p) {
    clubPane = p;
    $$(".club-tab").forEach((t) => t.classList.toggle("active", t.dataset.club === p));
    $("#clubFeed").classList.toggle("hidden", p !== "feed");
    $("#clubWallPane").classList.toggle("hidden", p !== "wall");
    $("#clubProfilePane").classList.toggle("hidden", p !== "profile");
    if (p === "feed") loadFeed();
    if (p === "wall") loadWall();
    if (p === "profile") loadProfile();
  }
  $$(".club-tab").forEach((t) => t.addEventListener("click", () => setClubPane(t.dataset.club)));

  $$("#composerTypes .ctype").forEach((c) => c.addEventListener("click", () => {
    $$("#composerTypes .ctype").forEach((x) => x.classList.remove("active"));
    c.classList.add("active"); composerType = c.dataset.ptype;
    $("#composerFile2Label").classList.toggle("hidden", composerType !== "transformation");
  }));

  function readImageFile(file, cb) {
    const img = new Image(), r = new FileReader();
    r.onload = () => { img.onload = () => {
      const maxW = 900, s = Math.min(1, maxW / img.width), w = Math.round(img.width * s), h = Math.round(img.height * s);
      const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
      cv.getContext("2d").drawImage(img, 0, 0, w, h);
      cb(cv.toDataURL("image/jpeg", 0.82));
    }; img.src = r.result; };
    r.readAsDataURL(file);
  }
  function renderComposerPhotos() {
    const h = $("#composerPhotos"); h.innerHTML = "";
    if (composerImg) h.insertAdjacentHTML("beforeend", `<img src="${esc(composerImg)}" alt=""/>`);
    if (composerImg2) h.insertAdjacentHTML("beforeend", `<img src="${esc(composerImg2)}" alt=""/>`);
  }
  $("#composerFile").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) readImageFile(f, (d) => { composerImg = d; renderComposerPhotos(); }); e.target.value = ""; });
  $("#composerFile2").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) readImageFile(f, (d) => { composerImg2 = d; renderComposerPhotos(); }); e.target.value = ""; });

  $("#composerPost").addEventListener("click", async () => {
    const text = $("#composerText").value.trim();
    if (!text && !composerImg) return toast("Share a few words or a photo 💗");
    try {
      await api("/api/community/post", { method: "POST", body: { type: composerType, text, image: composerImg, image2: composerImg2 } });
      $("#composerText").value = ""; composerImg = null; composerImg2 = null; renderComposerPhotos();
      toast("Shared with the Club 💗"); loadFeed();
      // First post counts toward the First Week Quest + unlocks the community
      // achievement — refresh those surfaces immediately, not on next navigation.
      loadRitual(); loadNotifications();
    } catch (err) { toast(err.message); }
  });

  async function loadFeed() {
    const host = $("#clubFeedList");
    if (!host.childElementCount) host.innerHTML = `<div class="feed-skeleton"></div><div class="feed-skeleton"></div>`;
    try {
      renderPosts((await api("/api/community/feed")).posts, host);
      if (!host.childElementCount) host.innerHTML = `<p class="muted" style="text-align:center;padding:24px">No posts yet — be the first to share 💗</p>`;
    } catch (_) {
      host.innerHTML = `<div class="feed-error">Couldn't load the feed. <button class="btn btn-ghost btn-sm" id="feedRetry">Retry</button></div>`;
      const r = document.getElementById("feedRetry"); if (r) r.addEventListener("click", loadFeed);
    }
  }
  async function loadWall() {
    try {
      const d = await api("/api/community/wall"); const host = $("#clubWallList");
      renderPosts(d.posts, host);
      if (!d.posts.length) host.innerHTML = `<p class="muted" style="text-align:center;padding:24px">No transformations yet — share yours and inspire the Club ✨</p>`;
    } catch (_) {}
  }

  function timeAgo(iso) {
    if (!iso) return ""; const d = new Date(iso.replace(" ", "T") + (iso.includes("Z") ? "" : "Z"));
    const s = (Date.now() - d) / 1000;
    if (s < 60) return "just now"; if (s < 3600) return Math.floor(s / 60) + "m";
    if (s < 86400) return Math.floor(s / 3600) + "h"; return Math.floor(s / 86400) + "d";
  }
  function renderPosts(posts, host) { host.innerHTML = ""; (posts || []).forEach((p) => host.appendChild(postCard(p))); }
  function avatarInner(o) { return o && o.avatar_img ? `<img src="${esc(o.avatar_img)}" alt=""/>` : esc((o && o.avatar) || "🌸"); }

  const _likeBusy = new Set();  // prevents duplicate/rapid like requests per post
  function postCard(p) {
    const el = document.createElement("div"); el.className = "post";
    const imgs = (p.type === "transformation" && p.image && p.image2)
      ? `<div class="post-imgs"><figure><img loading="lazy" src="${esc(p.image)}"/><figcaption>Before</figcaption></figure><figure><img loading="lazy" src="${esc(p.image2)}"/><figcaption>After</figcaption></figure></div>`
      : (p.image ? `<img class="post-img" loading="lazy" src="${esc(p.image)}"/>` : "");
    const adminDel = (user && user.is_admin)
      ? `<button class="post-del" data-delp="${p.id}" title="Delete post (admin)" aria-label="Delete post">🗑</button>` : "";
    // Report/Block menu — only on other members' posts (never your own).
    const canModerate = user && p.user_id && Number(p.user_id) !== Number(user.id);
    const kebab = canModerate
      ? `<button class="post-menu-btn" data-menu="${p.id}" title="More options" aria-label="More options" aria-haspopup="true">⋯</button>` : "";
    el.innerHTML = `
      <div class="post-head">
        <div class="post-avatar member-link" data-member="${p.user_id}" data-mname="${esc(p.username)}" role="button" tabindex="0" title="View profile">${avatarInner(p)}</div>
        <div class="post-who"><b class="member-link" data-member="${p.user_id}" data-mname="${esc(p.username)}" role="button" tabindex="0">${esc(p.username)}</b><div class="post-meta">${timeAgo(p.created_at)} · ${esc(p.type)}</div></div>
        <span class="lvl-badge">L${p.level} · ${esc(p.level_name)}</span>
        ${kebab}
        ${adminDel}
      </div>
      ${p.text ? `<p class="post-text">${esc(p.text)}</p>` : ""}
      ${imgs}
      <div class="post-actions">
        <button class="like-btn${p.liked ? " liked" : ""}" data-like="${p.id}" aria-pressed="${!!p.liked}">${p.liked ? "💗" : "🤍"} <span>${p.likes}</span></button>
        <button class="comment-toggle" data-ct="${p.id}">💬 <span>${p.comments}</span></button>
      </div>
      <div class="comments hidden" data-comments="${p.id}"></div>
      <div class="comment-add hidden" data-cadd="${p.id}">
        <input type="text" placeholder="Add a comment…" data-cinput="${p.id}" maxlength="400"/>
        <button class="btn btn-primary btn-sm" data-csend="${p.id}">Send</button>
      </div>`;
    el.querySelector(`[data-like="${p.id}"]`).addEventListener("click", (e) => likePost(e.currentTarget, p.id));
    el.querySelector(`[data-ct="${p.id}"]`).addEventListener("click", () => toggleComments(el, p.id));
    el.querySelector(`[data-csend="${p.id}"]`).addEventListener("click", () => sendComment(el, p.id));
    el.querySelector(`[data-cinput="${p.id}"]`).addEventListener("keydown", (e) => { if (e.key === "Enter") sendComment(el, p.id); });
    if (adminDel) el.querySelector(`[data-delp="${p.id}"]`).addEventListener("click", () => adminDeletePost(p.id, el));
    el.querySelectorAll(`.member-link[data-member="${p.user_id}"]`).forEach((m) =>
      m.addEventListener("click", () => openMemberProfile(p.user_id, p.username)));
    if (kebab) el.querySelector(`[data-menu="${p.id}"]`).addEventListener("click", (e) => {
      e.stopPropagation();
      openContentMenu(e.currentTarget, { type: "post", id: p.id, userId: p.user_id, username: p.username });
    });
    return el;
  }

  // Minimalist line icons (monochrome, currentColor) — no emoji, premium native feel.
  const ICON = {
    flag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"/><path d="M5 4.5h10.4l-1.8 3 1.8 3H5"/></svg>',
    person: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.4"/><path d="M5.6 20a6.4 6.4 0 0 1 12.8 0"/></svg>',
    block: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.2"/><path d="M6.4 6.4l11.2 11.2"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12.5l5 5 10-11"/></svg>',
  };

  // WKWebView-safe confirmation modal (window.confirm()/alert() are no-ops in the iOS
  // WebView). Animated entrance/exit; optional async onConfirm shows an in-modal
  // loading spinner then a success state. Returns Promise<boolean>.
  function confirmDialog({ title, message, confirmLabel = "Confirm", danger = true, onConfirm = null, successMessage = "Done" }) {
    return new Promise((resolve) => {
      const ov = document.createElement("div"); ov.className = "report-ov";
      ov.innerHTML = `<div class="confirm-card" role="dialog" aria-modal="true" aria-label="${esc(title)}">
          <h3>${esc(title)}</h3>
          <p class="report-sub">${esc(message)}</p>
          <div class="report-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-cancel>Cancel</button>
            <button type="button" class="btn btn-sm ${danger ? "confirm-danger" : "btn-primary"}" data-ok>${esc(confirmLabel)}</button>
          </div>
        </div>`;
      document.body.appendChild(ov);
      const card = ov.querySelector(".confirm-card");
      requestAnimationFrame(() => ov.classList.add("show"));   // triggers CSS enter transition
      let settled = false;
      const dismiss = (result) => {
        if (settled) return; settled = true;
        ov.classList.remove("show");
        const fin = () => { ov.remove(); resolve(result); };
        card.addEventListener("transitionend", fin, { once: true });
        setTimeout(fin, 380);  // fallback if transitionend doesn't fire
      };
      const okBtn = ov.querySelector("[data-ok]"), cancelBtn = ov.querySelector("[data-cancel]");
      cancelBtn.onclick = () => dismiss(false);
      ov.addEventListener("pointerdown", (e) => { if (e.target === ov) dismiss(false); });
      okBtn.onclick = async () => {
        if (!onConfirm) { dismiss(true); return; }
        okBtn.disabled = cancelBtn.disabled = true;
        const label = okBtn.innerHTML;
        okBtn.innerHTML = '<span class="mod-spinner" aria-hidden="true"></span>';
        try {
          await onConfirm();
          card.classList.add("confirm-done");
          card.innerHTML = `<div class="confirm-success"><span class="confirm-check">${ICON.check}</span><p>${esc(successMessage)}</p></div>`;
          setTimeout(() => dismiss(true), 820);
        } catch (err) {
          okBtn.disabled = cancelBtn.disabled = false;
          okBtn.innerHTML = label;
          let ep = card.querySelector(".confirm-error");
          if (!ep) { ep = document.createElement("p"); ep.className = "confirm-error"; card.querySelector(".report-actions").insertAdjacentElement("beforebegin", ep); }
          ep.textContent = (err && err.message) ? err.message : "Something went wrong. Please try again.";
        }
      };
    });
  }

  /* ---- report / block (community safety) ---- */
  // Popover anchored to the ⋯ button. Outside-close uses a document 'pointerdown'
  // listener (NOT 'click' — in iOS WKWebView 'click' doesn't fire on empty/non-
  // interactive areas, which left the menu stuck). It toggles on the same button,
  // auto-closes when another post's menu opens, closes on scroll/resize, and is
  // position:fixed so scrolling never leaves it floating in the wrong place.
  let _menuEl = null, _menuAnchor = null;
  function _onDocPointerDown(e) {
    if (!_menuEl) return;
    if (_menuEl.contains(e.target)) return;                       // inside menu → item handler acts
    if (_menuAnchor && _menuAnchor.contains(e.target)) return;    // same ⋯ → let its click toggle
    closeContentMenu();
  }
  function closeContentMenu() {
    const m = _menuEl; _menuEl = null; _menuAnchor = null;
    document.removeEventListener("pointerdown", _onDocPointerDown, true);
    window.removeEventListener("scroll", closeContentMenu, true);
    window.removeEventListener("resize", closeContentMenu);
    if (m) {  // animate out, then remove (a fresh open creates its own element)
      m.classList.remove("open"); m.classList.add("closing");
      const rm = () => m.remove();
      m.addEventListener("transitionend", rm, { once: true });
      setTimeout(rm, 240);
    }
  }
  function openContentMenu(anchor, ctx) {
    if (_menuAnchor === anchor) { closeContentMenu(); return; }   // tap same ⋯ again → close
    closeContentMenu();                                           // opening another → close previous
    _menuAnchor = anchor;
    const m = document.createElement("div");
    m.className = "content-menu";
    const who = ctx.username ? esc(ctx.username) : "this member";
    const label = ctx.type === "comment" ? "Report comment" : "Report post";
    m.innerHTML =
      `<button data-act="report-content"><span class="cm-ic">${ICON.flag}</span><span>${label}</span></button>` +
      `<button data-act="report-user"><span class="cm-ic">${ICON.person}</span><span>Report ${who}</span></button>` +
      `<button class="cm-danger" data-act="block"><span class="cm-ic">${ICON.block}</span><span>Block ${who}</span></button>`;
    document.body.appendChild(m); _menuEl = m;
    // position:fixed → viewport coords (no scrollY); flip above the anchor near the bottom edge.
    const r = anchor.getBoundingClientRect();
    m.style.left = `${Math.round(Math.max(8, Math.min(r.right - 200, window.innerWidth - 208)))}px`;
    const below = r.bottom + 6;
    if (below + m.offsetHeight > window.innerHeight - 8) {
      m.style.top = `${Math.round(Math.max(8, r.top - m.offsetHeight - 6))}px`;
      m.classList.add("cm-up");   // CSS sets transform-origin to bottom so it grows upward
    } else {
      m.style.top = `${Math.round(below)}px`;
    }
    requestAnimationFrame(() => m.classList.add("open"));   // spring-like enter transition
    m.querySelector('[data-act="report-content"]').onclick = () => {
      closeContentMenu();
      reportDialog({ content_type: ctx.type, content_id: ctx.id, reported_user_id: ctx.userId, who });
    };
    m.querySelector('[data-act="report-user"]').onclick = () => {
      closeContentMenu();
      reportDialog({ content_type: "profile", reported_user_id: ctx.userId, who });
    };
    m.querySelector('[data-act="block"]').onclick = () => { closeContentMenu(); confirmBlock(ctx.userId, who); };
    document.addEventListener("pointerdown", _onDocPointerDown, true);
    window.addEventListener("scroll", closeContentMenu, true);
    window.addEventListener("resize", closeContentMenu);
  }

  const REPORT_REASONS = [
    ["harassment", "Harassment"], ["bullying", "Bullying"], ["hate", "Hate speech"],
    ["sexual", "Sexual content"], ["inappropriate", "Inappropriate content"],
    ["spam", "Spam"], ["other", "Other"],
  ];
  function reportDialog(opts) {
    const ov = document.createElement("div");
    ov.className = "report-ov";
    ov.innerHTML =
      `<div class="report-card" role="dialog" aria-modal="true" aria-label="Report">
        <h3>Report ${esc(opts.who || "content")}</h3>
        <p class="report-sub">Why are you reporting this? Our team reviews every report confidentially.</p>
        <div class="report-reasons">${REPORT_REASONS.map(([v, l]) =>
          `<button type="button" class="report-reason" data-reason="${v}">${l}</button>`).join("")}</div>
        <textarea class="report-desc" maxlength="1000" placeholder="Add any details (optional)…"></textarea>
        <div class="report-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-cancel>Cancel</button>
          <button type="button" class="btn confirm-danger btn-sm" data-submit disabled>Submit report</button>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const card = ov.querySelector(".report-card");
    requestAnimationFrame(() => ov.classList.add("show"));
    let reason = "", settled = false;
    const submitBtn = ov.querySelector("[data-submit]");
    ov.querySelectorAll(".report-reason").forEach((b) => b.addEventListener("click", () => {
      reason = b.dataset.reason;
      ov.querySelectorAll(".report-reason").forEach((x) => x.classList.toggle("sel", x === b));
      submitBtn.disabled = false;
    }));
    const dismiss = () => {
      if (settled) return; settled = true;
      ov.classList.remove("show");
      const fin = () => ov.remove();
      card.addEventListener("transitionend", fin, { once: true });
      setTimeout(fin, 380);
    };
    ov.addEventListener("pointerdown", (e) => { if (e.target === ov) dismiss(); });
    ov.querySelector("[data-cancel]").addEventListener("click", dismiss);
    submitBtn.addEventListener("click", async () => {
      if (!reason) return;
      submitBtn.disabled = true;
      const label = submitBtn.innerHTML;
      submitBtn.innerHTML = '<span class="mod-spinner" aria-hidden="true"></span>';
      try {
        const r = await api("/api/community/report", { method: "POST", body: {
          content_type: opts.content_type,
          content_id: opts.content_id || null,
          reported_user_id: opts.reported_user_id || null,
          reason,
          description: ov.querySelector(".report-desc").value.trim(),
        } });
        card.classList.add("confirm-done");
        card.innerHTML = `<div class="confirm-success"><span class="confirm-check">${ICON.check}</span><p>${esc(r.message || "Report received — thank you")}</p></div>`;
        setTimeout(dismiss, 900);
      } catch (err) {
        submitBtn.disabled = false; submitBtn.innerHTML = label;
        let ep = card.querySelector(".confirm-error");
        if (!ep) { ep = document.createElement("p"); ep.className = "confirm-error"; card.querySelector(".report-actions").insertAdjacentElement("beforebegin", ep); }
        ep.textContent = err.message || "Couldn't submit report. Please try again.";
      }
    });
  }

  const _blockBusy = new Set();  // prevents duplicate block requests for the same user
  async function confirmBlock(userId, who, onDone) {
    if (_blockBusy.has(userId)) return;
    const ok = await confirmDialog({
      title: `Block ${who}?`,
      message: `${who} will no longer be able to interact with you, and their content will be hidden from your feed.`,
      confirmLabel: "Block User", danger: true, successMessage: "User blocked",
      onConfirm: async () => {              // in-modal spinner → success, errors shown inline
        _blockBusy.add(userId);
        try { await api("/api/community/block", { method: "POST", body: { user_id: userId } }); }
        finally { _blockBusy.delete(userId); }
      },
    });
    if (ok) {
      if (typeof onDone === "function") onDone();   // close any open profile view
      loadFeed();  // their posts/comments disappear immediately (server-enforced, survives refresh)
    }
  }

  // Open another member's profile (read-only) with Block / Report actions. Uses the
  // existing GET /api/community/profile?user_id= route, which is block-aware (404 if
  // the member is blocked). Blocking here is enforced server-side; manage/unblock
  // lives in Club → My Profile → Blocked members.
  async function openMemberProfile(uid, username) {
    const isSelf = user && Number(uid) === Number(user.id);
    const ov = document.createElement("div");
    ov.className = "report-ov";
    ov.innerHTML = `<div class="member-card" role="dialog" aria-modal="true" aria-label="Member profile">
        <button class="member-x" data-close aria-label="Close">✕</button>
        <div class="member-loading">Loading…</div>
      </div>`;
    document.body.appendChild(ov);
    const card = ov.querySelector(".member-card");
    const close = () => ov.remove();
    ov.addEventListener("click", (e) => { if (e.target === ov) close(); });
    ov.querySelector("[data-close]").addEventListener("click", close);
    try {
      const d = await api(`/api/community/profile?user_id=${encodeURIComponent(uid)}`);
      const p = d.profile || {};
      const actions = isSelf ? "" :
        `<div class="member-actions">
           <button class="btn btn-ghost btn-sm" data-report><span class="mod-bic">${ICON.flag}</span>Report</button>
           <button class="btn btn-ghost btn-sm member-block" data-block><span class="mod-bic">${ICON.block}</span>Block</button>
         </div>`;
      const posts = (d.posts || []).slice(0, 6).map((po) => `
        <div class="member-post">
          ${po.text ? `<p>${esc(po.text)}</p>` : ""}
          ${po.image ? `<img loading="lazy" src="${esc(po.image)}"/>` : ""}
          <div class="member-post-meta">${timeAgo(po.created_at)} · ${esc(po.type)} · 💗 ${po.likes || 0}</div>
        </div>`).join("") || `<p class="muted" style="text-align:center;padding:14px">No posts yet.</p>`;
      card.innerHTML = `
        <button class="member-x" data-close aria-label="Close">✕</button>
        <div class="member-head">
          <div class="cav member-av">${avatarInner(p)}</div>
          <h3>${esc(p.username || username || "Member")}</h3>
          ${p.level ? `<span class="lvl-badge">Level ${p.level.level} · ${esc(p.level.name)}</span>` : ""}
          ${p.bio ? `<p class="member-bio">${esc(p.bio)}</p>` : ""}
          <div class="cprofile-stats">
            <div><b>${(p.stats && p.stats.posts) || 0}</b><span>Posts</span></div>
            <div><b>${(p.stats && p.stats.followers) || 0}</b><span>Followers</span></div>
            <div><b>${(p.stats && p.stats.following) || 0}</b><span>Following</span></div>
          </div>
          ${actions}
        </div>
        <div class="member-posts">${posts}</div>`;
      card.querySelector("[data-close]").addEventListener("click", close);
      if (!isSelf) {
        card.querySelector("[data-report]").addEventListener("click", () =>
          reportDialog({ content_type: "profile", reported_user_id: uid, who: p.username || username }));
        card.querySelector("[data-block]").addEventListener("click", () =>
          confirmBlock(uid, p.username || username, close));
      }
    } catch (err) {
      card.innerHTML = `<button class="member-x" data-close aria-label="Close">✕</button>
        <p class="muted" style="text-align:center;padding:28px 16px">This member's profile isn't available.</p>`;
      card.querySelector("[data-close]").addEventListener("click", close);
    }
  }

  // Optimistic like — instant UI, reconciled with the server, reverted on error.
  async function likePost(btn, id) {
    if (_likeBusy.has(id)) return;  // ignore rapid double-taps
    _likeBusy.add(id);
    const span = btn.querySelector("span");
    const wasLiked = btn.classList.contains("liked");
    const prevCount = +span.textContent || 0;
    const optLiked = !wasLiked;
    btn.classList.toggle("liked", optLiked);
    btn.setAttribute("aria-pressed", optLiked);
    btn.firstChild.textContent = (optLiked ? "💗" : "🤍") + " ";
    span.textContent = Math.max(0, prevCount + (optLiked ? 1 : -1));
    btn.classList.remove("pop"); void btn.offsetWidth; btn.classList.add("pop");  // restart pop anim
    try {
      const r = await api("/api/community/like", { method: "POST", body: { post_id: id } });
      btn.classList.toggle("liked", r.liked);
      btn.setAttribute("aria-pressed", r.liked);
      btn.firstChild.textContent = (r.liked ? "💗" : "🤍") + " ";
      span.textContent = r.likes;  // server is the source of truth
    } catch (err) {
      btn.classList.toggle("liked", wasLiked);  // revert
      btn.setAttribute("aria-pressed", wasLiked);
      btn.firstChild.textContent = (wasLiked ? "💗" : "🤍") + " ";
      span.textContent = prevCount;
      toast("Couldn't update like — check your connection.");
    } finally { _likeBusy.delete(id); }
  }

  async function toggleComments(el, id) {
    const box = el.querySelector(`[data-comments="${id}"]`), add = el.querySelector(`[data-cadd="${id}"]`);
    const willShow = box.classList.contains("hidden");
    box.classList.toggle("hidden", !willShow); add.classList.toggle("hidden", !willShow);
    if (willShow && box.dataset.loaded !== "1") {
      box.innerHTML = `<p class="muted cmt-loading">Loading comments…</p>`;
      try {
        const d = await api(`/api/community/comments?post_id=${id}`);
        renderComments(box, d.comments, id); box.dataset.loaded = "1";
      } catch (_) { box.innerHTML = `<p class="muted" style="font-size:13px">Couldn't load comments — tap 💬 to retry.</p>`; }
    }
  }
  function renderComments(box, comments, postId) {
    if (!comments || !comments.length) {
      box.innerHTML = `<p class="muted" style="font-size:13px">Be the first to cheer her on 💗</p>`; return;
    }
    const canDel = user && user.is_admin;
    box.innerHTML = comments.map((c) => {
      const canRpt = user && c.user_id && Number(c.user_id) !== Number(user.id);
      return `
      <div class="comment" data-comment="${c.id}">
        <div class="cav">${avatarInner(c)}</div>
        <div class="comment-body"><b>${esc(c.username)}</b>${esc(c.text)}</div>
        ${canRpt ? `<button class="cmt-rpt" data-rptc="${c.id}" data-rptu="${c.user_id}" data-rptn="${esc(c.username)}" title="Report comment" aria-label="Report comment">${ICON.flag}</button>` : ""}
        ${canDel ? `<button class="cmt-del" data-delc="${c.id}" title="Delete comment (admin)" aria-label="Delete comment">✕</button>` : ""}
      </div>`; }).join("");
    if (canDel) box.querySelectorAll("[data-delc]").forEach((b) =>
      b.addEventListener("click", () => adminDeleteComment(b.dataset.delc, b, postId, box)));
    box.querySelectorAll("[data-rptc]").forEach((b) => b.addEventListener("click", () =>
      reportDialog({ content_type: "comment", content_id: +b.dataset.rptc, reported_user_id: +b.dataset.rptu, who: b.dataset.rptn })));
  }
  async function sendComment(el, id) {
    const inp = el.querySelector(`[data-cinput="${id}"]`), btn = el.querySelector(`[data-csend="${id}"]`);
    const text = inp.value.trim(); if (!text) return;
    btn.disabled = true; inp.disabled = true;
    try {
      const d = await api("/api/community/comment", { method: "POST", body: { post_id: id, text } });
      inp.value = "";
      const box = el.querySelector(`[data-comments="${id}"]`);
      renderComments(box, d.comments, id); box.dataset.loaded = "1";
      const span = el.querySelector(`[data-ct="${id}"] span`); span.textContent = d.comments.length;
    } catch (err) { toast(err.message || "Couldn't post comment."); }
    finally { btn.disabled = false; inp.disabled = false; inp.focus(); }
  }

  // ---- admin moderation ----
  async function adminDeletePost(id, el) {
    const ok = await confirmDialog({
      title: "Delete this post?", message: "This removes it for everyone and can't be undone.",
      confirmLabel: "Delete", danger: true, successMessage: "Post deleted",
      onConfirm: async () => { await api(`/api/admin/community/post?post_id=${id}`, { method: "DELETE" }); },
    });
    if (!ok) return;
    el.style.transition = "opacity .25s ease, transform .25s ease"; el.style.opacity = "0"; el.style.transform = "scale(.97)";
    setTimeout(() => el.remove(), 250);
  }
  async function adminDeleteComment(cid, btn, postId, box) {
    const ok = await confirmDialog({
      title: "Delete this comment?", message: "This can't be undone.",
      confirmLabel: "Delete", danger: true, successMessage: "Comment deleted",
      onConfirm: async () => { await api(`/api/admin/community/comment?comment_id=${cid}`, { method: "DELETE" }); },
    });
    if (!ok) return;
    const row = btn.closest(".comment"); if (row) row.remove();
    const span = document.querySelector(`[data-ct="${postId}"] span`);  // keep the count in sync
    if (span) span.textContent = Math.max(0, (+span.textContent || 1) - 1);
    if (!box.querySelector(".comment")) renderComments(box, [], postId);
  }

  async function loadProfile() {
    try {
      const d = await api("/api/community/profile"); const p = d.profile, host = $("#clubProfilePane");
      host.innerHTML = `
        <div class="cprofile-head">
          <div class="cprofile-avatar">${avatarInner(p)}</div>
          <label class="btn btn-ghost btn-sm" for="cpPic" style="margin-top:8px">📷 Edit profile picture</label>
          <input type="file" id="cpPic" accept="image/*" hidden />
          <h3>${esc(p.username)}</h3>
          <span class="lvl-badge cprofile-lvl">Level ${p.level.level} · ${esc(p.level.name)}</span>
          <div class="cprofile-prog"><i style="width:${p.level.progress}%"></i></div>
          <div class="post-meta">${p.level.points} pts${p.level.next_at ? ` · ${p.level.next_at - p.level.points} to next level` : " · max level 👑"}</div>
          <div class="cprofile-stats">
            <div><b>${p.stats.posts}</b><span>Posts</span></div>
            <div><b>${p.stats.followers}</b><span>Followers</span></div>
            <div><b>${p.stats.following}</b><span>Following</span></div>
          </div>
          <div class="cprofile-edit">
            <input id="cpUser" value="${esc(p.username)}" maxlength="24" placeholder="Username"/>
            <textarea id="cpBio" maxlength="200" placeholder="Your bio">${esc(p.bio || "")}</textarea>
            <button class="btn btn-ghost btn-sm" id="cpSave">Save profile</button>
          </div>
        </div>
        <div class="cprofile-blocked" id="cpBlockedWrap">
          <button class="btn btn-ghost btn-sm" id="cpBlockedToggle" type="button" aria-expanded="false"><span class="mod-bic">${ICON.block}</span>Blocked members</button>
          <div class="cp-blocked-list hidden" id="cpBlockedList"></div>
        </div>
        <div class="feed-list" id="cpPosts"></div>`;
      renderPosts(d.posts || [], $("#cpPosts"));
      wireBlockedManager();
      $("#cpPic").addEventListener("change", (e) => {
        const file = e.target.files[0]; if (!file) return;
        readImageFile(file, async (dataUrl) => {
          try { await api("/api/community/profile", { method: "POST", body: { avatar_img: dataUrl } }); toast("Profile picture updated 💗"); loadProfile(); }
          catch (err) { toast(err.message); }
        });
        e.target.value = "";
      });
      $("#cpSave").addEventListener("click", async () => {
        try { await api("/api/community/profile", { method: "POST", body: { username: $("#cpUser").value, bio: $("#cpBio").value } }); toast("Profile updated 💗"); loadProfile(); }
        catch (err) { toast(err.message); }
      });
    } catch (_) {}
  }

  // Blocked-members manager inside the Club profile pane: list + unblock.
  function wireBlockedManager() {
    const toggle = $("#cpBlockedToggle"), list = $("#cpBlockedList");
    if (!toggle || !list) return;
    toggle.addEventListener("click", async () => {
      const show = list.classList.contains("hidden");
      list.classList.toggle("hidden", !show);
      toggle.setAttribute("aria-expanded", show ? "true" : "false");
      if (show) await loadBlocked(list);
    });
  }
  async function loadBlocked(list) {
    list.innerHTML = `<p class="muted" style="font-size:13px;padding:6px 2px">Loading…</p>`;
    try {
      const d = await api("/api/community/blocked");
      const items = d.blocked || [];
      if (!items.length) { list.innerHTML = `<p class="muted" style="font-size:13px;padding:6px 2px">You haven't blocked anyone.</p>`; return; }
      list.innerHTML = "";
      items.forEach((b) => {
        const row = document.createElement("div"); row.className = "cp-blocked-row";
        row.innerHTML = `<div class="cav">${avatarInner(b)}</div><b>${esc(b.username)}</b>
          <button class="btn btn-ghost btn-sm" data-unblock="${b.user_id}">Unblock</button>`;
        row.querySelector("[data-unblock]").addEventListener("click", async () => {
          const ok = await confirmDialog({
            title: `Unblock ${b.username}?`,
            message: `${b.username}'s posts and comments will be visible to you again.`,
            confirmLabel: "Unblock", danger: false, successMessage: "Unblocked",
            onConfirm: async () => { await api("/api/community/unblock", { method: "POST", body: { user_id: b.user_id } }); },
          });
          if (!ok) return;
          row.style.transition = "opacity .25s ease"; row.style.opacity = "0";
          setTimeout(() => {
            row.remove();
            if (!list.childElementCount) list.innerHTML = `<p class="muted" style="font-size:13px;padding:6px 2px">You haven't blocked anyone.</p>`;
          }, 250);
        });
        list.appendChild(row);
      });
    } catch (err) { list.innerHTML = `<p class="muted" style="font-size:13px;padding:6px 2px">Couldn't load blocked members.</p>`; }
  }

  /* ---------- helpers ---------- */
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  const r1 = (n) => Math.round((n || 0) * 10) / 10;

  /* ---------- image fallbacks ---------- */
  // Moved out of an inline onerror handler so the CSP can drop
  // script-src 'unsafe-inline'. Hides a broken image and reveals its placeholder.
  (function wireImageFallbacks() {
    document.querySelectorAll(".founder-img").forEach((img) => {
      const ph = img.nextElementSibling;
      const fail = () => { img.style.display = "none"; if (ph) ph.style.display = "grid"; };
      img.addEventListener("error", fail);
      if (img.complete && img.naturalWidth === 0) fail();  // already failed before JS ran
    });
  })();

  /* ---------- go ---------- */
  boot();
})();
