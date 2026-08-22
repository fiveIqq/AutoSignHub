/**
 * Challenge classification, injected via executeScript({ func }).
 * Self-contained — stringified and run in the page, so no imports and no
 * closure over module scope.
 *
 * The point is to separate "a captcha widget exists" from "a human is needed".
 * Those are very different: an invisible or managed Turnstile is also an
 * iframe, and it clears itself in a second or two without any interaction.
 *
 * Returns { kind, vendor, detail, evidence[] } where kind is one of:
 *   none         nothing challenge-like on the page
 *   passive      a widget that does not ask for interaction (invisible mode,
 *                reCAPTCHA v3 badge) — no human needed
 *   passed       a response token is already filled in, challenge cleared
 *   checkbox     one gesture clears it (Turnstile/hCaptcha checkbox, slider)
 *   image        pick-the-pictures / puzzle — a human has to actually work
 *   interstitial full-page Cloudflare block, the app itself never loaded
 */

/**
 * Wait for the human to clear a challenge, by polling for a filled response
 * token. Returns { solved, vendor, waitedMs }.
 *
 * This does not touch the widget. The person clicks it; this only notices when
 * they are done, so the rest of the check-in can carry on without them having
 * to press the check-in button a second time.
 */
export function waitForSolve(waitMs) {
  const SELECTORS = [
    ['input[name="cf-turnstile-response"]', "turnstile"],
    ['textarea[name="cf-turnstile-response"]', "turnstile"],
    ['textarea[name="g-recaptcha-response"]', "recaptcha"],
    ['input[name="h-captcha-response"]', "hcaptcha"],
    ['textarea[name="h-captcha-response"]', "hcaptcha"],
  ];

  const started = Date.now();

  const filled = () => {
    for (const pair of SELECTORS) {
      let els = [];
      try {
        els = document.querySelectorAll(pair[0]);
      } catch {
        continue;
      }
      for (const el of els) {
        const v = el.value == null ? "" : String(el.value);
        if (v.length > 20) return pair[1];
      }
    }
    // Geetest reports success in the DOM rather than a token field.
    try {
      if (document.querySelector(".geetest_success, .geetest_success_radar_tip")) return "geetest";
    } catch {
      /* ignore */
    }
    return "";
  };

  return new Promise((resolve) => {
    const deadline = started + Math.max(1000, waitMs || 0);
    const tick = () => {
      let vendor = "";
      try {
        vendor = filled();
      } catch {
        /* ignore */
      }
      if (vendor) {
        clearInterval(timer);
        resolve({ solved: true, vendor, waitedMs: Date.now() - started });
        return;
      }
      if (Date.now() >= deadline) {
        clearInterval(timer);
        resolve({ solved: false, vendor: "", waitedMs: Date.now() - started });
      }
    };
    const timer = setInterval(tick, 500);
    tick();
  });
}

export function classifyChallenge(waitMs) {
  const evidence = [];
  const note = (s) => {
    if (s && !evidence.includes(s)) evidence.push(s);
  };

  const q = (sel) => {
    try {
      return Array.prototype.slice.call(document.querySelectorAll(sel));
    } catch {
      return [];
    }
  };

  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    if (r.width < 4 || r.height < 4) return false;
    let cs = null;
    try {
      cs = getComputedStyle(el);
    } catch {
      return true;
    }
    return !cs || (cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0");
  };

  const frames = () => q("iframe");
  const srcOf = (f) => String(f.src || f.getAttribute?.("src") || "");
  const boxOf = (el) => {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    return Math.round(r.width) + "x" + Math.round(r.height);
  };

  // A filled response token is the one unambiguous "already cleared" signal.
  const TOKENS = [
    ['input[name="cf-turnstile-response"]', "turnstile"],
    ['textarea[name="cf-turnstile-response"]', "turnstile"],
    ['textarea[name="g-recaptcha-response"]', "recaptcha"],
    ['input[name="h-captcha-response"]', "hcaptcha"],
    ['textarea[name="h-captcha-response"]', "hcaptcha"],
  ];

  const tokenFilled = () => {
    for (const pair of TOKENS) {
      for (const el of q(pair[0])) {
        const v = el.value == null ? "" : String(el.value);
        if (v.length > 20) return pair[1];
      }
    }
    return "";
  };

  const detect = () => {
    // 1. Full-page Cloudflare interstitial. The site's own app never rendered,
    //    so there is no check-in button to look for either way.
    for (const id of ["challenge-running", "cf-challenge-running", "challenge-stage", "cf-error-details"]) {
      const el = document.getElementById ? document.getElementById(id) : null;
      if (el) return { kind: "interstitial", vendor: "cloudflare", detail: "#" + id };
    }
    const title = String(document.title || "");
    if (/just a moment|checking your browser|attention required|请稍候|请稍等|正在验证/i.test(title)) {
      return { kind: "interstitial", vendor: "cloudflare", detail: "页面标题: " + title.slice(0, 60) };
    }

    // 2. Image / puzzle challenges that are open right now. Report at once —
    //    waiting will not make these go away.
    const hcapChallenge = frames().filter((f) => /hcaptcha\.com/i.test(srcOf(f)) && /frame=challenge/i.test(srcOf(f)) && vis(f));
    if (hcapChallenge.length) {
      return { kind: "image", vendor: "hcaptcha", detail: "图形挑战框已展开 " + boxOf(hcapChallenge[0]) };
    }
    const bframe = frames().filter((f) => /recaptcha\/(api2|enterprise)\/bframe/i.test(srcOf(f)));
    const bframeOpen = bframe.filter((f) => vis(f) && f.getBoundingClientRect().height > 100);
    if (bframeOpen.length) {
      return { kind: "image", vendor: "recaptcha", detail: "选图弹窗已展开 " + boxOf(bframeOpen[0]) };
    }

    // Geetest is common on Chinese-hosted sites.
    if (q(".geetest_success, .geetest_success_radar_tip, .geetest_radar_tip_content.geetest_success").filter(vis).length) {
      return { kind: "passed", vendor: "geetest", detail: "已显示验证通过" };
    }
    const gtPanel = q(".geetest_panel_box, .geetest_panel, .geetest_window, .geetest_item_img, .geetest_widget").filter(vis);
    if (gtPanel.length) return { kind: "image", vendor: "geetest", detail: "拼图/选字面板已展开" };
    const gtSlider = q(".geetest_slider_button, .geetest_btn_click").filter(vis);
    if (gtSlider.length) return { kind: "checkbox", vendor: "geetest", detail: "滑块" };
    const gtRadar = q(".geetest_radar_tip, .geetest_holder, .geetest_captcha, .geetest_btn").filter(vis);
    if (gtRadar.length) return { kind: "checkbox", vendor: "geetest", detail: "点选式验证条" };

    // Hand-rolled image captcha. These are not iframes, so the vendor probes
    // above never see them. Match on the image source, on a captcha-ish input,
    // or on the pairing of a small image with a text box inside a dialog —
    // several forks serve the image as a data: URI with no telltale filename.
    const capImg = q(
      'img[src*="captcha" i], img[src*="verify_code" i], img[src*="vcode" i],' +
        ' img[src*="authcode" i], img[src*="verifycode" i], img[src*="checkcode" i],' +
        ' img[alt*="验证码" i], img[alt*="captcha" i], canvas[id*="captcha" i], canvas[class*="captcha" i]'
    ).filter(vis);

    const capInput = q(
      'input[name*="captcha" i], input[name*="verify_code" i], input[name*="vcode" i],' +
        ' input[name*="authcode" i], input[id*="captcha" i], input[placeholder*="验证码" i],' +
        ' input[placeholder*="captcha" i]'
    ).filter(vis);

    if (capImg.length || capInput.length) {
      const both = capImg.length && capInput.length;
      return {
        kind: "image",
        vendor: "native",
        detail: both
          ? "站点自带图形验证码 + 输入框"
          : capImg.length
            ? "站点自带图形验证码"
            : "验证码输入框",
      };
    }

    // Last resort: a visible dialog holding a captcha-sized image next to a
    // short text input. Catches data: URI images with no useful attributes.
    const dialogs = q('[role="dialog"], .semi-modal-content, .ant-modal-content, .modal-content').filter(vis);
    for (const dlg of dialogs) {
      let imgs = [];
      let inputs = [];
      try {
        imgs = Array.prototype.slice.call(dlg.querySelectorAll("img, canvas")).filter(vis);
        inputs = Array.prototype.slice.call(dlg.querySelectorAll('input[type="text"], input:not([type])')).filter(vis);
      } catch {
        continue;
      }
      const captchaSized = imgs.filter((im) => {
        const r = im.getBoundingClientRect ? im.getBoundingClientRect() : { width: 0, height: 0 };
        return r.width >= 50 && r.width <= 260 && r.height >= 20 && r.height <= 110;
      });
      if (captchaSized.length && inputs.length) {
        return {
          kind: "image",
          vendor: "native",
          detail: `弹窗内图形验证码 ${boxOf(captchaSized[0])} + 输入框`,
        };
      }
    }

    // 3. Checkbox-class widgets.
    const tsFrames = frames().filter((f) => /challenges\.cloudflare\.com/i.test(srcOf(f)));
    const tsVisible = tsFrames.filter((f) => vis(f) && f.getBoundingClientRect().height >= 30);
    if (tsVisible.length) {
      return { kind: "checkbox", vendor: "turnstile", detail: "可见控件 " + boxOf(tsVisible[0]) };
    }
    const hcapBox = frames().filter(
      (f) => /hcaptcha\.com/i.test(srcOf(f)) && !/frame=challenge/i.test(srcOf(f)) && vis(f) && f.getBoundingClientRect().height >= 30
    );
    if (hcapBox.length) return { kind: "checkbox", vendor: "hcaptcha", detail: "勾选框 " + boxOf(hcapBox[0]) };
    const anchor = frames().filter(
      (f) => /recaptcha\/(api2|enterprise)\/anchor/i.test(srcOf(f)) && vis(f) && f.getBoundingClientRect().height >= 30
    );
    if (anchor.length) return { kind: "checkbox", vendor: "recaptcha", detail: "勾选框 " + boxOf(anchor[0]) };

    // 4. Present but not asking for anything.
    if (tsFrames.length) {
      return { kind: "passive", vendor: "turnstile", detail: "隐形控件，无需交互" };
    }
    if (q(".grecaptcha-badge").length) {
      return { kind: "passive", vendor: "recaptcha-v3", detail: "v3 徽标，无需交互" };
    }
    // An empty container that has not booted yet is worth one more poll.
    if (q(".cf-turnstile, .h-captcha, .g-recaptcha, #captcha, .captcha").filter(vis).length) {
      return { kind: "pending", vendor: "unknown", detail: "验证容器存在但尚未加载" };
    }
    return null;
  };

  return new Promise((resolve) => {
    const deadline = Date.now() + Math.max(300, waitMs || 0);
    let last = null;
    let timer = null;

    const done = (out) => {
      if (timer) clearInterval(timer);
      resolve({ kind: out.kind, vendor: out.vendor || "", detail: out.detail || "", evidence });
    };

    const tick = () => {
      let vendor = "";
      try {
        vendor = tokenFilled();
      } catch {
        /* ignore */
      }
      if (vendor) {
        note(vendor + ": 响应令牌已填充");
        done({ kind: "passed", vendor, detail: "响应令牌已填充，验证已通过" });
        return;
      }

      let d = null;
      try {
        d = detect();
      } catch (e) {
        done({ kind: "none", vendor: "", detail: "识别出错: " + String(e) });
        return;
      }
      if (d) {
        note(d.vendor + ": " + d.detail);
        // These will not resolve on their own.
        if (d.kind === "image") {
          done(d);
          return;
        }
        if (d.kind === "passed") {
          done(d);
          return;
        }
        last = d;
      }

      if (Date.now() >= deadline) {
        // A widget still visible and unsolved after the wait needs a human.
        // A pending container that never booted is treated as absent, not as
        // a blocker — guessing "needs human" there would mislabel the site.
        if (last && last.kind === "pending") {
          done({ kind: "none", vendor: last.vendor, detail: "验证容器始终未加载，视为无验证" });
          return;
        }
        done(last || { kind: "none", vendor: "", detail: "" });
      }
    };

    timer = setInterval(tick, 300);
    tick();
  });
}
