// Extras that only run inside the iPhone app (App Store requirements and iOS behaviour).
// In Safari, Chrome and the Android app this file does nothing.
(function(){
  var C = window.Capacitor;
  if (!(C && C.getPlatform && C.getPlatform() === "ios")) return;
  var P = C.Plugins || {};
  function es(){ var b = document.getElementById("lang-es"); return !!(b && b.classList.contains("active")); }
  function tx(en, sp){ return es() ? sp : en; }

  /* 1. Saving files: a web "download" does nothing inside an app, so open the share menu. */
  var blobs = {};
  var makeUrl = URL.createObjectURL.bind(URL);
  URL.createObjectURL = function(obj){ var u = makeUrl(obj); if (obj instanceof Blob) blobs[u] = obj; return u; };
  function share(name, blob){
    var r = new FileReader();
    r.onload = function(){
      P.GemstarShare.shareFile({ name: name, b64: String(r.result).split(",")[1] || "" })
        .catch(function(){ alert(tx("The file couldn't be saved. Please try again.", "No se pudo guardar el archivo. Inténtalo de nuevo.")); });
    };
    r.readAsDataURL(blob);
  }
  function takeDownload(a){
    var blob = a && a.hasAttribute("download") && blobs[a.href];
    if (!blob || !P.GemstarShare) return false;
    share(a.getAttribute("download") || "gemstar-file", blob);
    return true;
  }
  var click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function(){ if (!takeDownload(this)) return click.apply(this, arguments); };
  document.addEventListener("click", function(e){
    var a = e.target && e.target.closest && e.target.closest("a[download]");
    if (a && takeDownload(a)) e.preventDefault();
  }, true);

  /* 2. "Auto-Tune" is another company's trademark: say "Pitch Correction" in the app. */
  function clean(node){
    if (node.nodeType === 3){
      if (/auto-?tuned?/i.test(node.nodeValue)) node.nodeValue = node.nodeValue.replace(/Auto-Tuned/g, "Pitch Corrected").replace(/Auto-?[Tt]une/g, "Pitch Correction");
      return;
    }
    if (node.nodeType !== 1 || /^(SCRIPT|STYLE|TEXTAREA)$/.test(node.tagName)) return;
    for (var c = node.firstChild; c; c = c.nextSibling) clean(c);
  }

  function el(tag, text, css){ var n = document.createElement(tag); if (text) n.textContent = text; if (css) n.style.cssText = css; return n; }
  var linkCss = "background:none;border:0;padding:8px 0;color:var(--cyan);font:inherit;text-decoration:underline;cursor:pointer";

  /* 3. Restore Purchases */
  function restore(){
    if (!P.GemstarBilling) return;
    P.GemstarBilling.restore({ sync: true }).then(function(r){
      var list = (r && r.purchases) || [];
      if (!list.length){ alert(tx("No App Store subscription was found on this Apple account.", "No se encontró ninguna suscripción en esta cuenta de Apple.")); return; }
      var email = (prompt(tx("Email you used for this plan:", "Correo que usaste para este plan:")) || "").trim().toLowerCase();
      if (email.indexOf("@") < 1) return;
      return Promise.all(list.map(function(p){
        return fetch("/api/check-access", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: email, purchaseToken: p.purchaseToken }) }).then(function(x){ return x.json(); })
          .then(function(d){ if (d && d.ok) P.GemstarBilling.acknowledge({ purchaseToken: p.purchaseToken }); return d; });
      })).then(function(results){
        if (!results.some(function(d){ return d && d.ok; })){
          alert(tx("We couldn't restore that. Check it's the email you bought with.", "No pudimos restaurarlo. Verifica que sea el correo de la compra.")); return;
        }
        alert(tx("Restored. Enter the 6-digit code we email you to unlock your plan.", "Restaurado. Escribe el código de 6 dígitos que te enviamos."));
        if (window.gemstarShowGate) window.gemstarShowGate("plan");
        var input = document.getElementById("gate-email"), form = document.getElementById("gate-form");
        if (input && form){ input.value = email; if (form.requestSubmit) form.requestSubmit(); }
      });
    }).catch(function(){ alert(tx("Restore didn't work. Please try again.", "No se pudo restaurar. Inténtalo de nuevo.")); });
  }

  /* 4. Delete account */
  function deleteAccount(){
    var token = "", device = "";
    try { token = localStorage.getItem("gemstar_access_token") || ""; device = localStorage.getItem("gemstar_device_id") || ""; } catch(e){}
    if (!token){ alert(tx("Sign in first, then tap Delete account.", "Inicia sesión y luego toca Eliminar cuenta.")); if (window.gemstarShowGate) window.gemstarShowGate("plan"); return; }
    var typed = prompt(tx("This permanently deletes your projects, collabs and account data. It does not cancel an App Store subscription: cancel that under Manage. Type DELETE to confirm.",
      "Esto elimina para siempre tus proyectos, colaboraciones y datos. No cancela una suscripción del App Store: cancélala en Gestionar. Escribe DELETE para confirmar."));
    if (typed !== "DELETE") return;
    fetch("/api/check-access", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deleteAccount: "DELETE", token: token, deviceId: device }) })
      .then(function(r){ return r.json(); }).then(function(d){
        if (!d || !d.ok) throw new Error("failed");
        try { localStorage.removeItem("gemstar_access_token"); } catch(e){}
        alert(tx("Your account was deleted.", "Tu cuenta fue eliminada."));
        location.reload();
      }).catch(function(){ alert(tx("We couldn't delete it. Sign in again and retry, or email Gemstaraudio@gmail.com.", "No pudimos eliminarla. Inicia sesión de nuevo o escribe a Gemstaraudio@gmail.com.")); });
  }

  function init(){
    clean(document.body);
    new MutationObserver(function(list){
      list.forEach(function(m){ if (m.type === "characterData") clean(m.target); else Array.prototype.forEach.call(m.addedNodes, clean); });
    }).observe(document.body, { childList: true, subtree: true, characterData: true });

    var pricing = document.getElementById("pricing");
    if (pricing && P.GemstarBilling){
      var box = el("div", "", "text-align:center;font-size:13px;color:var(--ink-muted);padding:8px 12px");
      box.appendChild(el("p", tx("Plans are monthly and renew automatically until cancelled. Cancel at least 24 hours before renewal in your Apple account settings.",
        "Los planes son mensuales y se renuevan automáticamente hasta que canceles. Cancela al menos 24 horas antes en los ajustes de tu cuenta de Apple.")));
      var b = el("button", tx("Restore Purchases", "Restaurar compras"), linkCss); b.type = "button"; b.onclick = restore; box.appendChild(b);
      [["https://www.apple.com/legal/internet-services/itunes/dev/stdeula/", tx("Terms of Use", "Términos de uso")], ["/privacy.html", tx("Privacy Policy", "Política de privacidad")]].forEach(function(l){
        var a = el("a", l[1], "color:var(--cyan);margin-left:14px"); a.href = l[0]; box.appendChild(a);
      });
      pricing.appendChild(box);
      // Show Apple's real prices, which can differ by country.
      P.GemstarBilling.products().then(function(r){
        var cards = pricing.querySelectorAll(".tier");
        (r.products || []).forEach(function(p){
          var card = cards[["gemstar_starter", "gemstar_mix", "gemstar_unlimited"].indexOf(p.productId)];
          var price = card && card.querySelector(".price");
          if (price && price.firstChild) price.firstChild.nodeValue = p.price;
        });
      }).catch(function(){});
    }
    var footer = document.querySelector("footer");
    if (footer){
      var d = el("button", tx("Delete account", "Eliminar cuenta"), linkCss); d.type = "button"; d.onclick = deleteAccount; footer.appendChild(d);
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
