/**
 * FEKOPI PAYMENT GATEWAY — Universal One-Script Integration SDK
 *
 * Official Distributable Browser Script (fekopi.js / fekopi-checkout.js)
 * Provides zero-JavaScript button configuration [data-fekopi-pay] and programmatic Fekopi.pay({...})
 * Launches the responsive iframe checkout modal with background blur.
 * Emits normalized browser payment events and manages checkout modal lifecycle.
 *
 * Fully backwards-compatible with [data-youpi-pay] and Youpi globals.
 */

(function (globalScope) {
  'use strict';

  // Prevent multiple initializations
  if (globalScope.__FEKOPI_SDK_INITIALIZED__) {
    return;
  }
  globalScope.__FEKOPI_SDK_INITIALIZED__ = true;

  const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

  function sanitizeModalUrl(url) {
    try {
      const parsed = new URL(url, window.location.href);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch {}
    return 'about:blank';
  }

  /**
   * Helper: extract configuration from the <script> tag loading this file.
   */
  function getScriptConfig() {
    if (!isBrowser) return {};

    const script = document.currentScript ||
      document.querySelector('script[src*="fekopi.js"], script[src*="fekopi-checkout.js"], script[src*="youpi.js"], script[src*="youpi-checkout.js"]');

    if (!script) return {};

    let scriptUrl = '';
    try {
      scriptUrl = new URL(script.src, window.location.href);
    } catch (e) { }

    const origin = scriptUrl ? scriptUrl.origin : (window.location.protocol + '//' + window.location.hostname + ':7000');

    return {
      merchantId: script.getAttribute('data-merchant-id') || '',
      apiUrl: script.getAttribute('data-api-url') || origin,
      portalUrl: script.getAttribute('data-portal-url') || script.getAttribute('data-checkout-url') || origin,
      currency: script.getAttribute('data-currency') || 'INR',
      name: script.getAttribute('data-name') || 'Merchant Store',
      themeColor: script.getAttribute('data-theme-color') || '#6366f1',
      successUrl: script.getAttribute('data-success-url') || '',
      failedUrl: script.getAttribute('data-failed-url') || '',
      suspiciousUrl: script.getAttribute('data-suspicious-url') || '',
      expiredUrl: script.getAttribute('data-expired-url') || '',
      cancelledUrl: script.getAttribute('data-cancelled-url') || ''
    };
  }

  const scriptConfig = getScriptConfig();

  /**
   * FekopiCheckout class
   */
  class FekopiCheckout {
    /**
     * @param {{
     *   order_id?: string,
     *   orderId?: string,
     *   amount?: number | string,
     *   currency?: string,
     *   name?: string,
     *   description?: string,
     *   customer?: { name?: string, email?: string, phone?: string },
     *   metadata?: Record<string, any>,
     *   paymentId?: string,
     *   checkoutUrl?: string,
     *   portalUrl?: string,
     *   apiUrl?: string,
     *   theme?: { color?: string },
     *   handler?: (result: any) => void,
     *   onSuccess?: (result: any) => void,
     *   onFailed?: (result: any) => void,
     *   onPaymentFailed?: (result: any) => void,
     *   onSuspicious?: (result: any) => void,
     *   onExpired?: (result: any) => void,
     *   onCancelled?: (result: any) => void,
     *   onClose?: () => void,
     *   successUrl?: string,
     *   failedUrl?: string,
     *   suspiciousUrl?: string,
     *   expiredUrl?: string,
     *   cancelledUrl?: string
     * }} options
     */
    constructor(options = {}) {
      const defaultPortal = isBrowser
        ? (scriptConfig.portalUrl || window.location.origin)
        : 'http://localhost:7000';

      const defaultApi = isBrowser
        ? (scriptConfig.apiUrl || defaultPortal)
        : 'http://localhost:6100';

      this.options = Object.assign({
        order_id: '',
        orderId: '',
        amount: 0,
        currency: scriptConfig.currency || 'INR',
        name: scriptConfig.name || 'Merchant Store',
        description: 'Order Payment',
        customer: {},
        metadata: {},
        paymentId: '',
        checkoutUrl: '',
        portalUrl: defaultPortal,
        apiUrl: defaultApi,
        theme: { color: scriptConfig.themeColor || '#6366f1' },
        handler: null,
        onSuccess: null,
        onFailed: null,
        onPaymentFailed: null,
        onSuspicious: null,
        onExpired: null,
        onCancelled: null,
        onClose: null,
        successUrl: scriptConfig.successUrl || '',
        failedUrl: scriptConfig.failedUrl || '',
        suspiciousUrl: scriptConfig.suspiciousUrl || '',
        expiredUrl: scriptConfig.expiredUrl || '',
        cancelledUrl: scriptConfig.cancelledUrl || ''
      }, options);

      // Normalize order ID
      if (!this.options.orderId && this.options.order_id) {
        this.options.orderId = this.options.order_id;
      }
      if (!this.options.order_id && this.options.orderId) {
        this.options.order_id = this.options.orderId;
      }

      this.isOpen = false;
      this.backdrop = null;
      this.container = null;
      this.iframe = null;

      this._handleMessage = this._handleMessage.bind(this);
    }

    /**
     * Primary static programmatic entry point: Fekopi.pay(options)
     */
    static async pay(options = {}) {
      const instance = new FekopiCheckout(options);

      // If checkoutUrl is already provided, open modal directly
      if (instance.options.checkoutUrl) {
        instance.open();
        return instance;
      }

      // If paymentId is already provided, construct checkoutUrl and open
      if (instance.options.paymentId) {
        instance.options.checkoutUrl = `${instance.options.portalUrl}/checkout/${instance.options.paymentId}`;
        instance.open();
        return instance;
      }

      // Direct client creation if amount is provided
      if (instance.options.amount) {
        try {
          const apiBase = instance.options.apiUrl || instance.options.portalUrl;
          const createEndpoint = `${apiBase}/api/v1/payments`;
          const merchantId = options.merchantId || scriptConfig.merchantId || '00000000-0000-0000-0000-000000000001';
          const orderId = instance.options.orderId || `order_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

          const resp = await fetch(createEndpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Merchant-Id': merchantId,
              'X-Client-Checkout': 'true',
              'X-Fekopi-Client': 'true'
            },
            body: JSON.stringify({
              orderId,
              amount: instance.options.amount,
              currency: instance.options.currency || 'INR',
              customer: instance.options.customer,
              metadata: instance.options.metadata,
              name: instance.options.name,
              description: instance.options.description,
              isClientCheckout: true,
              source: 'CLIENT_SDK'
            })
          });

          if (resp.ok) {
            const data = await resp.json();
            instance.options.paymentId = data.paymentId || data.id;
            instance.options.checkoutUrl = `${instance.options.portalUrl}/checkout/${instance.options.paymentId}`;
            instance.open();
            return instance;
          } else {
            const errBody = await resp.text();
            console.error('[Fekopi JS] Direct session create failed with status', resp.status, errBody);
          }
        } catch (e) {
          console.warn('[Fekopi JS] Direct session create error, fallback:', e);
        }
      }

      throw new Error('Create the payment on your server or pass checkoutUrl / paymentId / amount to Fekopi.pay().');
    }

    /**
     * Static helper: Fekopi.openCheckout(options)
     */
    static openCheckout(options) {
      return FekopiCheckout.pay(options);
    }

    /**
     * Backward-compatible static entry point: FekopiCheckout.open(options)
     */
    static open(options) {
      const instance = new FekopiCheckout(options);
      instance.open();
      return instance;
    }

    /**
     * Opens the responsive iframe checkout modal
     */
    open() {
      if (!isBrowser) {
        console.warn('FekopiCheckout.open() can only be invoked in a browser DOM environment.');
        return;
      }
      if (this.isOpen) return;
      this.isOpen = true;

      FekopiCheckout._ensureStyles();

      // 1. Create backdrop overlay
      this.backdrop = document.createElement('div');
      this.backdrop.className = 'fekopi-checkout-backdrop';

      // 2. Create modal container
      this.container = document.createElement('div');
      this.container.className = 'fekopi-checkout-container';

      // 3. Close button
      const closeBtn = document.createElement('button');
      closeBtn.className = 'fekopi-checkout-close-btn';
      closeBtn.innerHTML = '&times;';
      closeBtn.setAttribute('aria-label', 'Close checkout');
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        this.close();
      };
      this.container.appendChild(closeBtn);

      // 4. Create iframe
      this.iframe = document.createElement('iframe');
      this.iframe.className = 'fekopi-checkout-iframe';
      this.iframe.setAttribute('allow', 'payment; camera; clipboard-write');
      this.iframe.setAttribute('title', 'Fekopi Payment Checkout');

      let targetUrl = this.options.checkoutUrl;
      if (!targetUrl && this.options.paymentId) {
        targetUrl = `${this.options.portalUrl}/checkout/${this.options.paymentId}`;
      }
      this.iframe.src = sanitizeModalUrl(targetUrl);

      this.container.appendChild(this.iframe);
      this.backdrop.appendChild(this.container);

      // Close on backdrop click (outside container)
      this.backdrop.addEventListener('click', (e) => {
        if (e.target === this.backdrop) {
          this.close();
        }
      });

      // Prevent wheel/touch scrolling background on body
      document.body.style.overflow = 'hidden';
      document.body.appendChild(this.backdrop);

      // Animate in
      requestAnimationFrame(() => {
        if (this.backdrop) this.backdrop.classList.add('active');
        if (this.container) this.container.classList.add('active');
      });

      // Listen for iframe cross-origin postMessage events
      window.addEventListener('message', this._handleMessage);
    }

    /**
     * Closes the checkout modal gracefully
     */
    close() {
      if (!this.isOpen) return;
      this.isOpen = false;

      window.removeEventListener('message', this._handleMessage);
      document.body.style.overflow = '';

      if (this.container) {
        this.container.classList.remove('active');
        this.container.classList.add('closing');
      }
      if (this.backdrop) {
        this.backdrop.classList.remove('active');
        setTimeout(() => {
          if (this.backdrop && this.backdrop.parentNode) {
            this.backdrop.parentNode.removeChild(this.backdrop);
          }
          this.backdrop = null;
          this.container = null;
          this.iframe = null;
        }, 300);
      }

      if (typeof this.options.onClose === 'function') {
        try { this.options.onClose(); } catch (e) { console.error(e); }
      }
    }

    /**
     * Handles normalized message events from checkout portal
     */
    _handleMessage(event) {
      if (!event.data || typeof event.data !== 'object') return;
      const data = event.data;
      const type = data.type || data.event;

      if (!type) return;

      switch (type) {
        case 'PAYMENT_SUCCESS':
        case 'FEKOPI_PAYMENT_SUCCESS':
        case 'YOUPI_PAYMENT_SUCCESS':
          if (typeof this.options.onSuccess === 'function') {
            try { this.options.onSuccess(data); } catch (e) { console.error(e); }
          }
          if (typeof this.options.handler === 'function') {
            try { this.options.handler(data); } catch (e) { console.error(e); }
          }
          if (this.options.successUrl) {
            setTimeout(() => { window.location.href = this.options.successUrl; }, 1200);
          }
          break;

        case 'PAYMENT_FAILED':
        case 'FEKOPI_PAYMENT_FAILED':
        case 'YOUPI_PAYMENT_FAILED':
          if (typeof this.options.onFailed === 'function') {
            try { this.options.onFailed(data); } catch (e) { console.error(e); }
          }
          if (typeof this.options.onPaymentFailed === 'function') {
            try { this.options.onPaymentFailed(data); } catch (e) { console.error(e); }
          }
          if (this.options.failedUrl) {
            setTimeout(() => { window.location.href = this.options.failedUrl; }, 1200);
          }
          break;

        case 'PAYMENT_CANCELLED':
        case 'FEKOPI_PAYMENT_CANCELLED':
        case 'YOUPI_PAYMENT_CANCELLED':
          if (typeof this.options.onCancelled === 'function') {
            try { this.options.onCancelled(data); } catch (e) { console.error(e); }
          }
          this.close();
          if (this.options.cancelledUrl) {
            setTimeout(() => { window.location.href = this.options.cancelledUrl; }, 400);
          }
          break;

        case 'CLOSE_MODAL':
        case 'FEKOPI_CLOSE_MODAL':
        case 'YOUPI_CLOSE_MODAL':
          this.close();
          break;
      }
    }

    /**
     * Handles click on declarative [data-fekopi-pay] or [data-youpi-pay] button
     */
    static handleButtonClick(btn) {
      const orderId = btn.getAttribute('data-order-id') || '';
      const amount = btn.getAttribute('data-amount') || '0';
      const currency = btn.getAttribute('data-currency') || scriptConfig.currency || 'INR';
      const name = btn.getAttribute('data-name') || scriptConfig.name || 'Merchant Order';
      const description = btn.getAttribute('data-description') || 'Payment';
      const checkoutUrl = btn.getAttribute('data-checkout-url') || '';
      const paymentId = btn.getAttribute('data-payment-id') || '';
      const merchantId = btn.getAttribute('data-merchant-id') || scriptConfig.merchantId || '';

      const customer = {
        name: btn.getAttribute('data-customer-name') || '',
        email: btn.getAttribute('data-customer-email') || '',
        phone: btn.getAttribute('data-customer-phone') || btn.getAttribute('data-customer-mobile') || ''
      };

      let metadata = {};
      try {
        const rawMeta = btn.getAttribute('data-metadata');
        if (rawMeta) metadata = JSON.parse(rawMeta);
      } catch (e) { }

      const successUrl = btn.getAttribute('data-success-url') || scriptConfig.successUrl || '';
      const failedUrl = btn.getAttribute('data-failed-url') || scriptConfig.failedUrl || '';
      const suspiciousUrl = btn.getAttribute('data-suspicious-url') || scriptConfig.suspiciousUrl || '';
      const expiredUrl = btn.getAttribute('data-expired-url') || scriptConfig.expiredUrl || '';
      const cancelledUrl = btn.getAttribute('data-cancelled-url') || scriptConfig.cancelledUrl || '';

      FekopiCheckout.pay({
        order_id: orderId,
        orderId: orderId,
        amount: amount,
        currency: currency,
        name: name,
        description: description,
        customer: customer,
        metadata: metadata,
        checkoutUrl: checkoutUrl,
        paymentId: paymentId,
        merchantId: merchantId,
        successUrl: successUrl,
        failedUrl: failedUrl,
        suspiciousUrl: suspiciousUrl,
        expiredUrl: expiredUrl,
        cancelledUrl: cancelledUrl
      }).catch(err => {
        console.error('[Fekopi JS] Pay error:', err);
      });
    }

    static _ensureStyles() {
      if (!isBrowser) return;
      let styleEl = document.getElementById('fekopi-checkout-styles');
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'fekopi-checkout-styles';
        document.head.appendChild(styleEl);
      }
      styleEl.textContent = `
        .fekopi-checkout-backdrop {
          position: fixed;
          top: 0;
          left: 0;
          width: 100vw;
          width: 100%;
          height: 100vh;
          height: 100dvh;
          height: 100%;
          background: rgba(15, 23, 42, 0.78);
          backdrop-filter: blur(8px);
          -webkit-backdrop-filter: blur(8px);
          z-index: 2147483640;
          display: flex;
          align-items: center;
          justify-content: center;
          opacity: 0;
          transition: opacity 0.25s ease-out;
          touch-action: pan-y;
          overscroll-behavior: contain;
          user-select: none;
          -webkit-user-select: none;
          -webkit-tap-highlight-color: transparent;
        }
        .fekopi-checkout-backdrop.active {
          opacity: 1;
        }
        .fekopi-checkout-container {
          position: relative;
          width: 440px;
          max-width: 95vw;
          height: 680px;
          max-height: 92vh;
          background: #ffffff;
          border-radius: 18px;
          box-shadow: 0 25px 65px -12px rgba(15, 23, 42, 0.5);
          overflow: hidden;
          transform: translateY(20px) scale(0.98);
          transition: transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
          display: flex;
          flex-direction: column;
          touch-action: auto !important;
          user-select: auto !important;
          -webkit-user-select: auto !important;
        }
        .fekopi-checkout-container.active {
          transform: translateY(0) scale(1);
        }
        .fekopi-checkout-container.closing {
          transform: translateY(20px) scale(0.96);
        }
        .fekopi-checkout-iframe {
          width: 100%;
          height: 100%;
          border: none;
          flex: 1;
          background: #ffffff;
          touch-action: auto !important;
        }
        .fekopi-checkout-close-btn {
          position: absolute;
          top: 14px;
          right: 14px;
          width: 32px;
          height: 32px;
          border-radius: 50%;
          background: rgba(255, 255, 255, 0.25);
          border: none;
          color: #ffffff;
          font-size: 18px;
          cursor: pointer;
          z-index: 10;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: all 0.2s;
        }
        .fekopi-checkout-close-btn:hover {
          background: rgba(255, 255, 255, 0.45);
          transform: scale(1.05);
        }

        /* DESKTOP / PC MODAL STYLES */
        @media (min-width: 768px) {
          .fekopi-checkout-container {
            width: 920px;
            max-width: 95vw;
            height: 610px;
            max-height: 92vh;
            border-radius: 20px;
            box-shadow: 0 30px 80px -15px rgba(15, 23, 42, 0.45);
          }
          .fekopi-checkout-close-btn {
            display: none;
          }
        }

        /* MOBILE BOTTOM DRAWER STYLES */
        @media (max-width: 767px) {
          .fekopi-checkout-backdrop {
            position: fixed !important;
            inset: 0 !important;
            top: 0 !important;
            left: 0 !important;
            right: 0 !important;
            bottom: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            display: flex !important;
            align-items: flex-end !important;
            justify-content: center !important;
            padding: 0 !important;
            margin: 0 !important;
          }
          .fekopi-checkout-container {
            width: 100vw !important;
            max-width: 100vw !important;
            height: 92vh !important;
            height: 92dvh !important;
            max-height: 95vh !important;
            border-bottom-left-radius: 0 !important;
            border-bottom-right-radius: 0 !important;
            border-top-left-radius: 24px !important;
            border-top-right-radius: 24px !important;
            margin: 0 !important;
            transform: translateY(100%) !important;
            transition: transform 0.3s cubic-bezier(0.16, 1, 0.3, 1) !important;
            box-shadow: 0 -10px 40px rgba(0, 0, 0, 0.5) !important;
            touch-action: auto !important;
            overflow: hidden !important;
          }
          .fekopi-checkout-container.active {
            transform: translateY(0) !important;
          }
          .fekopi-checkout-container.closing {
            transform: translateY(100%) !important;
          }
        }
      `;
    }
  }

  // Auto-bind click listener for all [data-fekopi-pay] and [data-youpi-pay] buttons on page
  if (isBrowser) {
    document.addEventListener('click', function (e) {
      const btn = e.target && e.target.closest && (e.target.closest('[data-fekopi-pay]') || e.target.closest('[data-youpi-pay]'));
      if (btn) {
        e.preventDefault();
        FekopiCheckout.handleButtonClick(btn);
      }
    });
  }

  // Export globals
  globalScope.FekopiCheckout = FekopiCheckout;
  globalScope.Fekopi = FekopiCheckout;
  globalScope.YoupiCheckout = FekopiCheckout;
  globalScope.Youpi = FekopiCheckout;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = FekopiCheckout;
    module.exports.FekopiCheckout = FekopiCheckout;
    module.exports.Fekopi = FekopiCheckout;
    module.exports.YoupiCheckout = FekopiCheckout;
    module.exports.Youpi = FekopiCheckout;
  }
})(typeof window !== 'undefined' ? window : globalThis);
