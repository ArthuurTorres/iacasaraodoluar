(function () {
  'use strict';

  var pollTimer = null;
  var lastState = 'unknown';

  function $(id) { return document.getElementById(id); }

  function bridge() {
    return window.__adminBridge || {
      api: function (path, opts) {
        opts = opts || {};
        opts.headers = opts.headers || {};
        var tok = localStorage.getItem('admin_token') || '';
        if (tok) opts.headers['x-admin-token'] = tok;
        if (opts.body && typeof opts.body === 'object') {
          opts.headers['Content-Type'] = 'application/json';
          opts.body = JSON.stringify(opts.body);
        }
        return fetch(window.location.origin + path, opts).then(function (r) {
          return r.json().catch(function () { return {}; });
        });
      },
      showToast: function (msg) { console.log('[whatsapp-qr]', msg); },
    };
  }

  function formatWaNumber(num) {
    var d = String(num || '').replace(/\D/g, '');
    if (d.length === 13 && d.indexOf('55') === 0) {
      return '+55 (' + d.slice(2, 4) + ') ' + d.slice(4, 9) + '-' + d.slice(9);
    }
    if (d.length === 12 && d.indexOf('55') === 0) {
      return '+55 (' + d.slice(2, 4) + ') ' + d.slice(4, 8) + '-' + d.slice(8);
    }
    return d || '';
  }

  function updateSidebarBadge(info) {
    var dot = $('wa-rail-dot');
    var sub = $('wa-rail-sub');
    if (!dot || !sub) return;
    var st = (info && info.state) || 'unknown';
    dot.className = 'status-dot';
    if (st === 'open') {
      dot.classList.add('on');
      sub.textContent = info.ownerNumber ? formatWaNumber(info.ownerNumber) : 'Conectado · QR';
    } else if (st === 'connecting') {
      dot.classList.add('warn');
      sub.textContent = 'Aguardando QR Code';
    } else if (st === 'close' || st === 'closed') {
      dot.classList.add('off');
      sub.textContent = 'Desconectado · Conectar';
    } else {
      sub.textContent = 'Conexão & QR Code';
    }
  }

  function renderModalState(info, qrData) {
    var pill = $('wa-m-pill');
    var meta = $('wa-m-meta');
    var qrWrap = $('wa-m-qr-wrap');
    var qrImg = $('wa-m-qr-img');
    var qrCanvas = $('wa-m-qr-canvas');
    var qrEmpty = $('wa-m-qr-empty');
    var pairBox = $('wa-m-pair');
    var pairCode = $('wa-m-pair-code');

    var st = (qrData && qrData.state) || (info && info.state) || 'unknown';
    var connected = st === 'open';
    var instName = (info && info.instance) || (qrData && qrData.instance) || 'casaraodoluar';

    if (pill) {
      if (connected) {
        pill.className = 'pill pill-ok';
        pill.textContent = 'Conectado';
      } else if (st === 'connecting') {
        pill.className = 'pill pill-warn';
        pill.textContent = 'Aguardando leitura do QR';
      } else {
        pill.className = 'pill pill-danger';
        pill.textContent = 'Desconectado';
      }
    }

    if (meta) {
      var parts = ['Instância: ' + instName];
      if (info && info.ownerNumber) parts.push('Número: ' + formatWaNumber(info.ownerNumber));
      if (info && info.profileName) parts.push(info.profileName);
      meta.textContent = parts.join(' · ');
    }

    var hasBase64 = Boolean(qrData && qrData.qrBase64);
    var hasCode = Boolean(qrData && qrData.code);

    if (connected) {
      if (qrImg) { qrImg.style.display = 'none'; qrImg.removeAttribute('src'); }
      if (qrCanvas) qrCanvas.style.display = 'none';
      if (pairBox) pairBox.style.display = 'none';
      if (qrEmpty) {
        qrEmpty.style.display = 'flex';
        qrEmpty.innerHTML =
          '<div style="font-size:34px;line-height:1">✅</div>' +
          '<div style="font-weight:700;color:var(--ink);font-size:14.5px">WhatsApp conectado!</div>' +
          '<div style="font-size:12.5px;color:var(--ink-3);max-width:300px;text-align:center">' +
            'Se as mensagens pararem de chegar no painel, clique em <strong>Desconectar e gerar novo QR</strong> abaixo e escaneie novamente pelo celular.' +
          '</div>';
      }
      if (qrWrap) qrWrap.classList.add('is-connected');
      return;
    }

    if (qrWrap) qrWrap.classList.remove('is-connected');

    if (hasBase64 && qrImg) {
      qrImg.src = qrData.qrBase64;
      qrImg.style.display = 'block';
      if (qrCanvas) qrCanvas.style.display = 'none';
      if (qrEmpty) qrEmpty.style.display = 'none';
    } else if (hasCode && qrCanvas && window.QRious) {
      new window.QRious({
        element: qrCanvas,
        value: qrData.code,
        size: 256,
        level: 'M',
        background: '#ffffff',
        foreground: '#111827',
      });
      qrCanvas.style.display = 'block';
      if (qrImg) qrImg.style.display = 'none';
      if (qrEmpty) qrEmpty.style.display = 'none';
    } else if (qrEmpty) {
      if (qrImg) qrImg.style.display = 'none';
      if (qrCanvas) qrCanvas.style.display = 'none';
      qrEmpty.style.display = 'flex';
      qrEmpty.innerHTML =
        '<div style="font-size:28px;line-height:1">📱</div>' +
        '<div style="font-weight:600;color:var(--ink);font-size:13.5px">Pronto para gerar o QR Code</div>' +
        '<div style="font-size:12px;color:var(--ink-3);text-align:center">Clique em <strong>Gerar QR Code</strong> abaixo para exibir o código de leitura.</div>';
    }

    if (pairBox && pairCode) {
      if (qrData && qrData.pairingCode) {
        pairCode.textContent = qrData.pairingCode;
        pairBox.style.display = 'flex';
      } else {
        pairBox.style.display = 'none';
      }
    }
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(function () {
      var modal = $('wa-qr-modal');
      if (!modal || !modal.classList.contains('active')) {
        stopPolling();
        return;
      }
      bridge().api('/admin/whatsapp/status').then(function (info) {
        if (!info) return;
        updateSidebarBadge(info);
        if (info.connected && lastState !== 'open') {
          lastState = 'open';
          renderModalState(info, null);
          bridge().showToast('WhatsApp conectado com sucesso!', 'ok');
          stopPolling();
        } else if (info.state) {
          lastState = info.state;
        }
      }).catch(function () {});
    }, 3000);
  }

  function fetchStatus(openLoad) {
    return bridge().api('/admin/whatsapp/status').then(function (info) {
      if (!info) return;
      lastState = info.state || 'unknown';
      updateSidebarBadge(info);
      if (openLoad) {
        if (info.connected) {
          renderModalState(info, null);
        } else {
          renderModalState(info, null);
          requestQrCode(false);
        }
      }
      return info;
    }).catch(function () {});
  }

  function requestQrCode(showFeedback) {
    var btn = $('wa-btn-qr');
    var qrEmpty = $('wa-m-qr-empty');
    if (btn) { btn.disabled = true; btn.textContent = 'Gerando QR...'; }
    if (qrEmpty && qrEmpty.style.display !== 'none') {
      qrEmpty.innerHTML = '<div style="font-size:13px;color:var(--ink-3)">Gerando QR Code na Evolution API...</div>';
    }
    return bridge().api('/admin/whatsapp/connect', { method: 'POST' }).then(function (d) {
      if (!d || !d.ok) {
        bridge().showToast((d && d.error) || 'Não foi possível gerar o QR Code', 'error');
        return;
      }
      lastState = d.state || lastState;
      updateSidebarBadge(d);
      renderModalState(d, d);
      if (!d.connected) {
        startPolling();
        if (showFeedback) bridge().showToast('QR Code atualizado! Escaneie pelo WhatsApp.', 'ok');
      } else {
        stopPolling();
        if (showFeedback) bridge().showToast('WhatsApp já está conectado!', 'ok');
      }
    }).catch(function () {
      bridge().showToast('Erro ao consultar Evolution API', 'error');
    }).finally(function () {
      if (btn) { btn.disabled = false; btn.textContent = 'Atualizar / Gerar QR'; }
    });
  }

  function openModal() {
    var modal = $('wa-qr-modal');
    if (!modal) return;
    modal.classList.add('active');
    var qrEmpty = $('wa-m-qr-empty');
    if (qrEmpty) {
      qrEmpty.style.display = 'flex';
      qrEmpty.innerHTML = '<div style="font-size:13px;color:var(--ink-3)">Verificando conexão com a Evolution API...</div>';
    }
    fetchStatus(true);
  }

  function closeModal() {
    var modal = $('wa-qr-modal');
    if (modal) modal.classList.remove('active');
    stopPolling();
  }

  function bind() {
    var openBtn = $('rail-wa-btn');
    if (openBtn) openBtn.addEventListener('click', openModal);

    var closeBtn = $('wa-m-close');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);

    var modal = $('wa-qr-modal');
    if (modal) {
      modal.addEventListener('click', function (e) {
        if (e.target === modal) closeModal();
      });
    }
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && modal && modal.classList.contains('active')) closeModal();
    });

    var qrBtn = $('wa-btn-qr');
    if (qrBtn) qrBtn.addEventListener('click', function () { requestQrCode(true); });

    var restartBtn = $('wa-btn-restart');
    if (restartBtn) {
      restartBtn.addEventListener('click', function () {
        restartBtn.disabled = true;
        restartBtn.textContent = 'Reiniciando...';
        bridge().api('/admin/whatsapp/restart', { method: 'POST' }).then(function (d) {
          if (d && d.ok) {
            bridge().showToast('Conexão reiniciada! Status: ' + (d.state || 'ok'), 'ok');
            fetchStatus(true);
          } else {
            bridge().showToast((d && d.error) || 'Falha ao reiniciar conexão', 'error');
          }
        }).catch(function () {
          bridge().showToast('Erro ao reiniciar instância', 'error');
        }).finally(function () {
          restartBtn.disabled = false;
          restartBtn.textContent = 'Reiniciar conexão';
        });
      });
    }

    var logoutBtn = $('wa-btn-logout');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', function () {
        if (!window.confirm('Deseja desconectar a sessão atual do WhatsApp e gerar um novo QR Code para escanear pelo celular?')) {
          return;
        }
        logoutBtn.disabled = true;
        logoutBtn.textContent = 'Desconectando...';
        var qrEmpty = $('wa-m-qr-empty');
        if (qrEmpty) {
          qrEmpty.style.display = 'flex';
          qrEmpty.innerHTML = '<div style="font-size:13px;color:var(--ink-3)">Desconectando sessão antiga e gerando novo QR Code...</div>';
        }
        bridge().api('/admin/whatsapp/logout', { method: 'POST' }).then(function (d) {
          if (d && d.ok) {
            lastState = d.state || 'connecting';
            updateSidebarBadge(d);
            renderModalState(d, d);
            startPolling();
            if (d.qrBase64 || d.code) {
              bridge().showToast('Sessão encerrada! Escaneie o novo QR Code.', 'ok');
            } else {
              bridge().showToast('Sessão encerrada! Clique em "Atualizar / Gerar QR" se o código não aparecer em 3s.', 'ok');
              setTimeout(function () { requestQrCode(false); }, 2500);
            }
          } else {
            bridge().showToast((d && d.error) || 'Falha ao desconectar WhatsApp', 'error');
          }
        }).catch(function () {
          bridge().showToast('Erro ao desconectar WhatsApp', 'error');
        }).finally(function () {
          logoutBtn.disabled = false;
          logoutBtn.textContent = 'Desconectar e gerar novo QR';
        });
      });
    }

    // Verifica status inicial assim que o painel estiver autenticado
    var panel = $('screen-panel');
    if (panel) {
      if (panel.classList.contains('active')) {
        setTimeout(function () { fetchStatus(false); }, 600);
      } else if (window.MutationObserver) {
        var obs = new window.MutationObserver(function () {
          if (panel.classList.contains('active')) {
            obs.disconnect();
            setTimeout(function () { fetchStatus(false); }, 400);
          }
        });
        obs.observe(panel, { attributes: true, attributeFilter: ['class'] });
      }
    }
    setInterval(function () {
      var p = $('screen-panel');
      if (p && p.classList.contains('active')) fetchStatus(false);
    }, 60000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }

  window.AdminWhatsAppQR = { open: openModal, refresh: fetchStatus };
})();
