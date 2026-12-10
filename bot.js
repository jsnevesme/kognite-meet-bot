const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
chromium.use(stealth);

const axios = require('axios');
const FormData = require('form-data');
const fs = require('fs');
const path = require('path');

class MeetBot {
  constructor(options = {}) {
    this.meetingUrl = options.meetingUrl;
    this.isTeams = options.provider === 'teams' || /teams\.(microsoft|live)\.com/i.test(this.meetingUrl || '');
    this.provider = this.isTeams ? 'teams' : 'google_meet';
    this.title = options.title || (this.isTeams ? 'Reunião Microsoft Teams' : 'Reunião Kognite');
    this.botName = options.botName || 'Kognite Bot';
    this.webhookUrl = options.webhookUrl || process.env.N8N_WEBHOOK_URL || 'https://n8n.kognite.io/webhook/meet-recording-finished';
    this.browser = null;
    this.context = null;
    this.page = null;
    this.transcriptEntries = [];
    this.speakersSet = new Set();
    this.startTime = null;
    this.endTime = null;
    this.isRunning = false;
    this.isStopping = false;
    this.wasAdmitted = false;
    this.state = 'initialized'; // initialized, launching, navigating, joining, in_call, completed, failed
    this.lastError = null;

    // Extrair código da reunião (Google Meet ou Teams)
    const match = (this.meetingUrl || '').match(/meet\.google\.com\/([a-z0-9-]+)/i);
    this.meetingCode = match ? match[1] : (this.isTeams ? 'teams-meeting' : '');

    // Carregar imagem de avatar para a câmera virtual animada
    const avatarPath = path.join(__dirname, 'avatar.jpg');
    this.avatarBase64 = fs.existsSync(avatarPath) ? fs.readFileSync(avatarPath).toString('base64') : '';
  }

  async start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.state = 'launching';
    this.startTime = new Date();

    console.log(`[MeetBot] >>> Iniciando "${this.botName}" para: ${this.meetingUrl} (Código: ${this.meetingCode})`);

    try {
      console.log(`[MeetBot] Passo 1: Lançando Google Chrome Oficial com Perfil Persistente (/app/chrome-profile)...`);
      const profileDir = path.join(__dirname, 'chrome-profile');
      this.context = await chromium.launchPersistentContext(profileDir, {
        channel: 'chrome',
        headless: true,
        permissions: ['microphone', 'camera'],
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        viewport: { width: 1280, height: 720 },
        locale: 'pt-BR',
        args: [
          '--use-fake-ui-for-media-stream',
          '--use-fake-device-for-media-stream',
          '--autoplay-policy=no-user-gesture-required',
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--window-size=1280,720'
        ]
      });
      this.browser = this.context.browser();

      // Carregar cookies de autenticação Google (cookies.json ou GOOGLE_COOKIES env)
      const cookiesFilePath = path.join(__dirname, 'cookies.json');
      let rawCookiesSource = null;
      if (fs.existsSync(cookiesFilePath)) {
        rawCookiesSource = fs.readFileSync(cookiesFilePath, 'utf8');
        console.log(`[MeetBot] Lendo cookies de autenticação do arquivo cookies.json...`);
      } else if (process.env.GOOGLE_COOKIES) {
        rawCookiesSource = process.env.GOOGLE_COOKIES.trim();
      }

      if (rawCookiesSource) {
        try {
          const parsed = JSON.parse(rawCookiesSource);
          const rawArray = Array.isArray(parsed) ? parsed : (parsed.cookies || []);
          
          const sanitizedCookies = rawArray.map(c => {
            const cookie = {
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path || '/'
            };
            if (typeof c.httpOnly === 'boolean') cookie.httpOnly = c.httpOnly;
            if (typeof c.secure === 'boolean') cookie.secure = c.secure;
            if (c.expirationDate) cookie.expires = c.expirationDate;

            if (c.sameSite) {
              const ss = String(c.sameSite).toLowerCase();
              if (ss === 'no_restriction' || ss === 'none') {
                cookie.sameSite = 'None';
              } else if (ss === 'lax') {
                cookie.sameSite = 'Lax';
              } else if (ss === 'strict') {
                cookie.sameSite = 'Strict';
              }
            }
            return cookie;
          });

          if (sanitizedCookies.length > 0) {
            await this.context.addCookies(sanitizedCookies);
            console.log(`[MeetBot] ${sanitizedCookies.length} cookies de autenticação Google carregados e sanitizados com sucesso!`);
          }
        } catch (err) {
          console.warn(`[MeetBot] Erro ao carregar cookies Google do env:`, err.message);
        }
      }

      this.page = this.context.pages()[0] || await this.context.newPage();

      // Ocultar sinalizadores de automação para evitar bloqueios
      await this.page.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        window.chrome = { runtime: {} };
      });

      // Expor função para capturar legendas em tempo real do DOM para o Node (com deduplicação inteligente)
      await this.page.exposeFunction('sendCaptionToNode', (speaker, text) => {
        if (!text || text.trim().length === 0) return;
        const cleanSpeaker = (speaker || 'Participante').trim();
        const cleanText = text.trim();
        if (cleanSpeaker.toLowerCase().includes('kognite bot')) return;

        const now = new Date();
        const timeStr = now.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', second: '2-digit' });
        
        this.speakersSet.add(cleanSpeaker);

        // Atualizar a última entrada se for o mesmo falante expandindo a frase
        const last = this.transcriptEntries[this.transcriptEntries.length - 1];
        if (last && last.speaker === cleanSpeaker && (now.getTime() - last.rawTime < 12000)) {
          if (cleanText.startsWith(last.text.substring(0, 15)) || last.text.startsWith(cleanText.substring(0, 15))) {
            last.text = cleanText;
            last.rawTime = now.getTime();
            return;
          }
        }

        this.transcriptEntries.push({
          timestamp: timeStr,
          rawTime: now.getTime(),
          speaker: cleanSpeaker,
          text: cleanText
        });
        console.log(`[MeetBot Legenda] [${timeStr}] ${cleanSpeaker}: ${cleanText.substring(0, 60)}...`);
      });

      this.state = 'navigating';
      console.log(`[MeetBot] Passo 3: Navegando para a chamada (${this.provider}): ${this.meetingUrl}`);
      await this.page.goto(this.meetingUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await this.page.waitForTimeout(3500);
      console.log(`[MeetBot] URL carregada: ${this.page.url()}`);

      // Se for Microsoft Teams, clicar em "Continuar neste navegador" caso a tela de launcher apareça
      if (this.isTeams) {
        const teamsWebSelectors = [
          'button[data-tid="joinOnWeb"]',
          'a[data-tid="joinOnWeb"]',
          'button:has-text("Continuar neste navegador")',
          'a:has-text("Continuar neste navegador")',
          'button:has-text("Continue on this browser")',
          'a:has-text("Continue on this browser")',
          'button:has-text("Ingressar na Web")',
          'button:has-text("Join on the web instead")'
        ];
        for (const sel of teamsWebSelectors) {
          try {
            const webBtn = await this.page.$(sel);
            if (webBtn && await webBtn.isVisible()) {
              console.log(`[MeetBot][Teams] Clicando para abrir no navegador: ${sel}`);
              await webBtn.click();
              await this.page.waitForTimeout(5000);
              break;
            }
          } catch (e) {}
        }
      }

      // Tratar possíveis popups de cookies ou termos do Google
      try {
        const dismissSelectors = [
          'button:has-text("Recusar tudo")',
          'button:has-text("Aceitar tudo")',
          'button:has-text("Entendi")',
          'button:has-text("Concordo")',
          'button:has-text("Ignorar")',
          'button:has-text("Dismiss")',
          'button:has-text("Got it")'
        ];
        for (const sel of dismissSelectors) {
          const btn = await this.page.$(sel);
          if (btn && await btn.isVisible()) {
            await btn.click();
            console.log(`[MeetBot] Popup dispensado: ${sel}`);
            await this.page.waitForTimeout(1000);
          }
        }
      } catch (e) {
        console.warn(`[MeetBot] Aviso ao dispensar popups:`, e.message);
      }

      // PASSO 4: Microfone e Câmera 100% DESLIGADOS (apenas a foto de perfil do Kognite Bot visível)
      if (!this.isTeams) {
        try {
          await this.page.keyboard.down('Control');
          await this.page.keyboard.press('d'); // Silenciar microfone
          await this.page.keyboard.press('e'); // Desligar câmera
          await this.page.keyboard.up('Control');
          console.log(`[MeetBot] Atalhos Ctrl+D e Ctrl+E enviados para desligar mic e câmera.`);
        } catch (err) {
          console.warn(`[MeetBot] Erro ao enviar atalhos de mic/cam:`, err.message);
        }
      }

      try {
        const turnOffMic = await this.page.$(
          this.isTeams
            ? '[data-tid="toggle-mute"][aria-checked="true"], button[aria-label*="Ativar mudo" i], button[aria-label*="Mute" i]'
            : 'button[aria-label*="desativar microfone" i], button[aria-label*="turn off microphone" i]'
        );
        if (turnOffMic && await turnOffMic.isVisible()) {
          await turnOffMic.click();
          console.log('[MeetBot] Microfone desativado via clique no botão.');
        }
        const turnOffCam = await this.page.$(
          this.isTeams
            ? '[data-tid="toggle-video"][aria-checked="true"], button[aria-label*="Desativar câmera" i], button[aria-label*="Turn camera off" i]'
            : 'button[aria-label*="desativar câmera" i], button[aria-label*="turn off camera" i]'
        );
        if (turnOffCam && await turnOffCam.isVisible()) {
          await turnOffCam.click();
          console.log('[MeetBot] Câmera desativada via clique no botão.');
        }
      } catch (e) {}

      // PASSO 4.5: Clicar em "Continuar como convidado" se exibido
      const guestButtonSelectors = [
        'button:has-text("Continuar como convidado")',
        'button:has-text("Continue as guest")',
        'button:has-text("Continue as a guest")',
        'button:has-text("convidado")',
        'button:has-text("guest")'
      ];

      for (const sel of guestButtonSelectors) {
        try {
          const guestBtn = await this.page.$(sel);
          if (guestBtn && await guestBtn.isVisible()) {
            console.log(`[MeetBot] Encontrado botão de convidado: "${sel}". Clicando...`);
            await guestBtn.click();
            await this.page.waitForTimeout(2000);
            break;
          }
        } catch (e) {}
      }

      // PASSO 5: Preencher nome do bot ("Kognite Bot") se campo de nome for solicitado
      const nameInputSelectors = [
        'input[data-tid="prejoin-display-name-input"]',
        'input[placeholder*="Digite seu nome" i]',
        'input[placeholder*="Type your name" i]',
        'input[placeholder*="nome" i]',
        'input[aria-label*="nome" i]',
        'input[placeholder*="name" i]',
        'input[aria-label*="name" i]'
      ];

      for (const sel of nameInputSelectors) {
        try {
          const input = await this.page.$(sel);
          if (input && await input.isVisible()) {
            await input.fill(this.botName);
            console.log(`[MeetBot] Nome preenchido no campo "${sel}": "${this.botName}"`);
            await this.page.waitForTimeout(1000);
            break;
          }
        } catch (e) {}
      }

      // PASSO 6: Clicar no botão para entrar na chamada ("Participar agora" ou "Pedir para participar")
      this.state = 'joining';
      const joinSelectors = this.isTeams
        ? [
            'button[data-tid="prejoin-join-button"]',
            'button:has-text("Ingressar agora")',
            'button:has-text("Join now")',
            'button:has-text("Participar agora")'
          ]
        : [
            'button:has-text("Participar agora")',
            'button:has-text("Pedir para participar")',
            'button:has-text("Join now")',
            'button:has-text("Ask to join")',
            'button[jsname="Qx7uuf"]',
            'button[jsname="CQylAd"]'
          ];

      let clickedJoin = false;
      for (const sel of joinSelectors) {
        try {
          const btn = await this.page.$(sel);
          if (btn && await btn.isVisible()) {
            const isDisabled = await btn.getAttribute('disabled');
            if (isDisabled !== null && isDisabled !== 'false') {
              console.log(`[MeetBot] Botão ${sel} ainda desabilitado, aguardando 1s...`);
              await this.page.waitForTimeout(1000);
            }
            await btn.click();
            console.log(`[MeetBot] Clicou com sucesso no botão de entrada: ${sel}`);
            clickedJoin = true;
            break;
          }
        } catch (e) {}
      }

      if (!clickedJoin) {
        console.log(`[MeetBot] Tentando submeter via tecla Enter...`);
        try {
          await this.page.keyboard.press('Enter');
        } catch (e) {}
      }

      console.log(`[MeetBot] Solicitação enviada! Aguardando admissão real na sala por até 10 minutos...`);

      const admissionTimeoutMs = Number(process.env.WAIT_ADMISSION_TIMEOUT_MS || 10 * 60 * 1000);
      const waitStartedAt = Date.now();
      let admitted = false;
      let admissionFailureReason = '';

      while (Date.now() - waitStartedAt < admissionTimeoutMs) {
        if (this.isStopping || !this.isRunning || !this.page || this.page.isClosed()) {
          admissionFailureReason = 'Sessão do navegador encerrada durante espera.';
          break;
        }

        const check = await this.page.evaluate((isTeamsMode) => {
          const text = (document.body ? document.body.innerText : '') || '';
          const lower = text.toLowerCase();

          const inLobby =
            lower.includes('pedindo para participar') ||
            lower.includes('asking to be let in') ||
            lower.includes('aguardando alguém permitir') ||
            lower.includes('waiting for someone to let you in') ||
            lower.includes('aguardando no lobby') ||
            lower.includes('waiting in the lobby') ||
            lower.includes('alguém na reunião deve permitir') ||
            lower.includes('someone in the meeting should let you in') ||
            lower.includes('avisaremos as pessoas na reunião');

          const rejectedOrEnded =
            lower.includes('ninguém respondeu') ||
            lower.includes('no one responded') ||
            lower.includes('você não pode participar') ||
            lower.includes("you can't join this call") ||
            lower.includes('a reunião terminou') ||
            lower.includes('a reunião foi encerrada') ||
            lower.includes('meeting ended') ||
            lower.includes('meeting has ended');

          if (isTeamsMode) {
            const teamsLeaveBtn = document.querySelector(
              'button#hangup-button, button[data-tid="call-hangup"], button[aria-label*="Sair" i], button[aria-label*="Leave" i]'
            );
            const teamsInCall = document.querySelector(
              '[data-tid="calling-roster-button"], [data-tid="more-button"], [data-tid="video-tile"], [data-tid="participant-tile"]'
            );
            return {
              inLobby,
              rejectedOrEnded,
              hasLeaveBtn: Boolean(teamsLeaveBtn),
              hasInCallControl: Boolean(teamsInCall),
            };
          }

          const leaveBtn = document.querySelector(
            'button[aria-label*="Sair da chamada" i], button[aria-label*="Leave call" i]'
          );
          const inCallControl = document.querySelector(
            '[data-participant-id], [data-requested-participant-id], button[aria-label*="Ativar legendas" i], button[aria-label*="Turn on captions" i]'
          );

          return {
            inLobby,
            rejectedOrEnded,
            hasLeaveBtn: Boolean(leaveBtn),
            hasInCallControl: Boolean(inCallControl),
          };
        }, this.isTeams);

        if (check.rejectedOrEnded) {
          admissionFailureReason = 'Chamada encerrada ou pedido expirado sem ninguém entrar na sala.';
          break;
        }

        if (!check.inLobby && check.hasLeaveBtn && check.hasInCallControl) {
          admitted = true;
          break;
        }

        await this.page.waitForTimeout(2000);
      }

      if (!admitted) {
        this.wasAdmitted = false;
        this.admissionFailureReason =
          admissionFailureReason || 'Ninguém entrou ou aceitou o bot na sala após 10 minutos de espera.';
        console.log(`[MeetBot] ${this.admissionFailureReason} Saindo sem criar arquivos.`);
        await this.stop();
        return;
      }

      this.wasAdmitted = true;
      this.startTime = new Date();
      this.state = 'in_call';
      console.log(`[MeetBot] >>> ADMITIDO NA SALA COM SUCESSO! Iniciando captura de áudio e legendas.`);

      // 1. Ativar legendas fechadas (Closed Captions) com foco explícito no botão correto
      try {
        await this.page.waitForTimeout(1500);
        const capSelectors = [
          'button:has-text("Ativar legendas")',
          'button[aria-label*="Ativar legendas" i]',
          'button[aria-label*="Turn on captions" i]',
          'button[aria-label*="legendas" i]'
        ];
        let clickedCap = false;
        for (const sel of capSelectors) {
          const btn = await this.page.$(sel);
          if (btn && await btn.isVisible()) {
            await btn.click();
            console.log(`[MeetBot] Legendas ativadas via botão: ${sel}`);
            clickedCap = true;
            break;
          }
        }
        if (!clickedCap) {
          await this.page.keyboard.press('c');
          console.log(`[MeetBot] Tecla 'c' pressionada para ativar legendas.`);
        }
      } catch (e) {}

      // 2. Injetar Capturador de Legendas DOM e Gravação de Áudio via MediaRecorder
      await this.page.evaluate(async () => {
        // Observador de Legendas (Google Meet + Microsoft Teams)
        const observer = new MutationObserver(() => {
          const captionNodes = document.querySelectorAll(
            'div[jscontroller="D1tHje"], div[jsname="YSxPsd"], .iTTPOb, [role="region"][aria-label*="Legendas" i], [role="region"][aria-label*="Captions" i], [data-tid="closed-caption-renderer-wrapper"], [data-tid="closed-caption-text"]'
          );
          captionNodes.forEach(node => {
            const speakerEl = node.querySelector('.zsMVvd, .jxFHg, [jsname="r4nke"], [data-tid="author"]');
            const textEl = node.querySelector('.iTTPOb, [jsname="tgaKEf"], [data-tid="closed-caption-text"]');
            const speaker = speakerEl ? speakerEl.innerText : 'Participante';
            const text = textEl ? textEl.innerText : (node.innerText || '');
            if (text && text.trim().length > 0) {
              window.sendCaptionToNode(speaker, text);
            }
          });
        });

        observer.observe(document.body, { childList: true, subtree: true });

        // Inicializar MediaRecorder capturando os elementos <audio> e <video> remotos (Meet + Teams)
        try {
          const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
          if (audioCtx.state === 'suspended') {
            await audioCtx.resume();
          }
          const destination = audioCtx.createMediaStreamDestination();

          // Âncora silenciosa para garantir que a stream de áudio nunca pare de gravar
          const osc = audioCtx.createOscillator();
          const gain = audioCtx.createGain();
          gain.gain.value = 0;
          osc.connect(gain);
          gain.connect(destination);
          osc.start();

          const attachAudios = () => {
            document.querySelectorAll('audio, video').forEach(mediaEl => {
              if (mediaEl.srcObject && !mediaEl._kogniteAttached) {
                const tracks = typeof mediaEl.srcObject.getAudioTracks === 'function' ? mediaEl.srcObject.getAudioTracks() : [];
                if (tracks.length === 0) return;
                mediaEl._kogniteAttached = true;
                try {
                  const source = audioCtx.createMediaStreamSource(mediaEl.srcObject);
                  source.connect(destination);
                } catch (e) {}
              }
            });
          };

          attachAudios();
          setInterval(attachAudios, 2000);

          window.kogniteAudioChunks = [];
          const recorder = new MediaRecorder(destination.stream, { mimeType: 'audio/webm' });
          recorder.ondataavailable = e => {
            if (e.data && e.data.size > 0) {
              window.kogniteAudioChunks.push(e.data);
            }
          };
          recorder.start(1000); // chunk a cada 1s
          window.kogniteRecorder = recorder;
          console.log('[Kognite In-Page] MediaRecorder iniciado com sucesso.');
        } catch (err) {
          console.error('[Kognite In-Page] Erro ao iniciar áudio:', err);
        }
      });

      // Loop de monitoramento de saída da chamada
      this.monitorMeetingStatus();

    } catch (err) {
      console.error(`[MeetBot Erro Fatal]:`, err.message);
      this.lastError = err.message;
      this.state = 'failed';
      await this.stop();
    }
  }

  async monitorMeetingStatus() {
    let aloneSeconds = 0;
    const checkInterval = setInterval(async () => {
      if (this.isStopping || !this.isRunning) {
        clearInterval(checkInterval);
        return;
      }

      try {
        if (!this.page || this.page.isClosed()) {
          clearInterval(checkInterval);
          await this.stop();
          return;
        }

        // Verificar se a chamada foi encerrada ou se o bot ficou sozinho na sala
        const statusCheck = await this.page.evaluate((isTeamsMode) => {
          const bodyText = document.body ? document.body.innerText : '';
          const lower = bodyText.toLowerCase();
          const ended = (
            lower.includes('você saiu da reunião') ||
            lower.includes('você foi removido') ||
            lower.includes('a reunião terminou') ||
            lower.includes('a reunião foi encerrada') ||
            lower.includes('a chamada foi encerrada') ||
            lower.includes('qualidade da chamada') ||
            lower.includes('how was the call quality') ||
            lower.includes('you left the meeting') ||
            lower.includes('you were removed') ||
            lower.includes('meeting ended') ||
            lower.includes('call ended')
          );

          // Contar participantes e extrair nomes reais dos participantes na sala
          let count = 2;
          const names = [];
          const tiles = document.querySelectorAll(
            isTeamsMode
              ? '[data-tid="video-tile"], [data-tid="participant-tile"], [data-tid="roster-participant"]'
              : '[data-participant-id], [data-requested-participant-id]'
          );
          if (tiles.length > 0) {
            count = tiles.length;
            tiles.forEach(tile => {
              const nameEl = tile.querySelector('[data-self-name], .zWGUib, .XEazBc, span[dir="auto"], [data-tid="participant-name"]');
              const rawName = (nameEl ? nameEl.innerText : tile.getAttribute('data-self-name') || tile.getAttribute('aria-label') || '').trim();
              if (rawName && !rawName.toLowerCase().includes('kognite bot') && !rawName.toLowerCase().includes('você')) {
                names.push(rawName.split('\n')[0].trim());
              }
            });
          }
          const badge = document.querySelector(
            isTeamsMode
              ? '[data-tid="calling-roster-button"], button[aria-label*="Pessoas" i], button[aria-label*="People" i]'
              : '.uGOf1d, [aria-label*="Mostrar todos" i], [aria-label*="Show everyone" i]'
          );
          if (badge) {
            const m = (badge.innerText || badge.getAttribute('aria-label') || '').match(/\d+/);
            if (m) {
              const num = parseInt(m[0], 10);
              if (!isNaN(num)) count = Math.min(count, num);
            }
          }
          return { ended, count, names };
        }, this.isTeams);

        if (Array.isArray(statusCheck.names)) {
          statusCheck.names.forEach(n => {
            if (n && !this.speakersSet.has(n)) {
              this.speakersSet.add(n);
              console.log(`[MeetBot] Participante identificado na sala: ${n}`);
            }
          });
        }

        if (statusCheck.ended) {
          console.log(`[MeetBot] Chamada encerrada pelo anfitrião.`);
          clearInterval(checkInterval);
          await this.stop();
          return;
        }

        if (statusCheck.count <= 1) {
          aloneSeconds += 5;
          if (aloneSeconds >= 15) {
            console.log(`[MeetBot] Todos os outros participantes saíram (sala vazia por 15s). Encerrando gravação...`);
            clearInterval(checkInterval);
            await this.stop();
          }
        } else {
          aloneSeconds = 0;
        }
      } catch (e) {
        clearInterval(checkInterval);
        await this.stop();
      }
    }, 5000);
  }

  async stop() {
    if (this.isStopping) return;
    this.isStopping = true;
    this.endTime = new Date();
    this.state = this.state === 'failed' ? 'failed' : 'completed';

    console.log(`[MeetBot] Encerrando gravação da reunião...`);

    let audioBase64 = null;
    let audioSize = 0;

    // 1. Coletar áudio gravado da página antes de fechar o navegador via FileReader
    try {
      if (this.page && !this.page.isClosed()) {
        audioBase64 = await this.page.evaluate(async () => {
          if (!window.kogniteRecorder || !window.kogniteAudioChunks || window.kogniteAudioChunks.length === 0) {
            return null;
          }
          if (window.kogniteRecorder.state !== 'inactive') {
            window.kogniteRecorder.stop();
            await new Promise(r => setTimeout(r, 400));
          }
          const blob = new Blob(window.kogniteAudioChunks, { type: 'audio/webm' });
          return await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => {
              const dataUrl = reader.result || '';
              const base64 = dataUrl.split(',')[1] || null;
              resolve(base64);
            };
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(blob);
          });
        });

        if (audioBase64) {
          audioSize = Math.round((audioBase64.length * 3) / 4);
          console.log(`[MeetBot] Áudio extraído com sucesso! Tamanho aprox: ${(audioSize / 1024).toFixed(1)} KB`);
        }
      }
    } catch (err) {
      console.warn(`[MeetBot] Erro ao extrair áudio da página:`, err.message);
    }

    // 2. Fechar navegador e contexto persistente
    try {
      if (this.context) {
        await this.context.close();
        console.log(`[MeetBot] Contexto e navegador Chrome fechados.`);
      } else if (this.browser) {
        await this.browser.close();
        console.log(`[MeetBot] Navegador Chrome fechado.`);
      }
    } catch (e) {}

    // 3. Montar transcrição consolidada
    const formattedTranscript = this.transcriptEntries
      .map(entry => `[${entry.timestamp}] ${entry.speaker}: ${entry.text}`)
      .join('\n');

    const durationSeconds = this.startTime ? Math.round((this.endTime - this.startTime) / 1000) : 0;
    const durationMinutes = Math.round(durationSeconds / 60);

    console.log(`[MeetBot] Resumo da gravação:`);
    console.log(`• Foi admitido na sala: ${this.wasAdmitted}`);
    console.log(`• Duração: ${durationMinutes} min (${durationSeconds}s)`);
    console.log(`• Participantes detectados: ${Array.from(this.speakersSet).join(', ') || 'Nenhum'}`);
    console.log(`• Linhas de transcrição: ${this.transcriptEntries.length}`);

    // 4. Enviar payload completo para o webhook do n8n SOMENTE se foi admitido e houve participação real
    const hasRealMeetingData =
      this.wasAdmitted &&
      (this.transcriptEntries.length > 0 || (durationSeconds >= 20 && audioBase64 && audioSize > 1024));

    if (hasRealMeetingData) {
      await this.sendToN8n({
        title: this.title,
        meetingUrl: this.meetingUrl,
        startTime: this.startTime ? this.startTime.toISOString() : null,
        endTime: this.endTime.toISOString(),
        durationSeconds: durationSeconds,
        durationMinutes: durationMinutes,
        speakers: Array.from(this.speakersSet),
        transcript: formattedTranscript,
        audioBase64: audioBase64
      });
    } else {
      console.log(`[MeetBot] Reunião não admitida ou ninguém entrou na sala. Nenhum arquivo será salvo; enviando apenas aviso.`);
      await this.sendToN8n({
        event: 'MEET_NO_ONE_ENTERED',
        notAdmitted: true,
        title: this.title,
        meetingUrl: this.meetingUrl,
        reason: this.admissionFailureReason || 'Ninguém entrou na sala em 10 minutos.',
        durationSeconds: durationSeconds
      });
    }

    this.isRunning = false;
    this.isStopping = false;
    console.log(`[MeetBot] Ciclo do bot finalizado.`);
  }

  async sendToN8n(payload) {
    console.log(`[MeetBot] Enviando dados para o webhook n8n: ${this.webhookUrl}`);
    try {
      if (payload.audioBase64) {
        const form = new FormData();
        form.append('title', payload.title);
        form.append('meetingUrl', payload.meetingUrl);
        form.append('startTime', payload.startTime || '');
        form.append('endTime', payload.endTime || '');
        form.append('durationMinutes', String(payload.durationMinutes));
        form.append('durationSeconds', String(payload.durationSeconds));
        form.append('speakers', JSON.stringify(payload.speakers));
        form.append('transcript', payload.transcript);

        const rawBuffer = Buffer.from(payload.audioBase64, 'base64');
        let finalBuffer = rawBuffer;
        let finalFilename = `Reuniao_${new Date().toISOString().replace(/[:.]/g, '-')}.webm`;
        let finalContentType = 'audio/webm';

        // Converter para MP3 via ffmpeg para máxima compatibilidade e qualidade
        try {
          const { execSync } = require('child_process');
          const id = Date.now();
          const tmpWebm = `/tmp/raw_${id}.webm`;
          const tmpMp3 = `/tmp/audio_${id}.mp3`;
          fs.writeFileSync(tmpWebm, rawBuffer);
          execSync(`ffmpeg -y -i "${tmpWebm}" -vn -ar 16000 -ac 1 -b:a 24k "${tmpMp3}"`, { stdio: 'ignore' });
          if (fs.existsSync(tmpMp3)) {
            finalBuffer = fs.readFileSync(tmpMp3);
            finalFilename = `Reuniao_${new Date().toISOString().replace(/[:.]/g, '-')}.mp3`;
            finalContentType = 'audio/mpeg';
            console.log(`[MeetBot] Áudio convertido para MP3 com sucesso! (${(finalBuffer.length / 1024).toFixed(1)} KB)`);
          }
          try { fs.unlinkSync(tmpWebm); } catch (e) {}
          try { fs.unlinkSync(tmpMp3); } catch (e) {}
        } catch (convErr) {
          console.warn(`[MeetBot] Falha ao converter para MP3 (enviando WebM original):`, convErr.message);
        }

        form.append('file', finalBuffer, {
          filename: finalFilename,
          contentType: finalContentType
        });

        const res = await axios.post(this.webhookUrl, form, {
          headers: form.getHeaders(),
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
          timeout: 180000
        });
        console.log(`[MeetBot] n8n respondeu com status:`, res.status);
      } else {
        const res = await axios.post(this.webhookUrl, payload, {
          timeout: 30000,
          headers: { 'Content-Type': 'application/json' }
        });
        console.log(`[MeetBot] n8n respondeu com status:`, res.status);
      }
    } catch (err) {
      console.error(`[MeetBot] Erro ao enviar para o n8n:`, err.message);
    }
  }
}

async function performGoogleLogin(email, password, onSessionReady) {
  console.log(`[GoogleLogin] Iniciando login nativo no servidor para: ${email}`);
  let browser = null;
  try {
    console.log(`[GoogleLogin] Passo 1: Abrindo Google Chrome Oficial + Stealth...`);
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--window-size=1280,720'
      ]
    });

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 720 },
      locale: 'pt-BR'
    });

    const page = await context.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      window.chrome = { runtime: {} };
    });

    const statePath = path.join(__dirname, 'state.json');
    if (onSessionReady) onSessionReady({ browser, context, page, statePath });

    console.log(`[GoogleLogin] Passo 2: Navegando para accounts.google.com...`);
    await page.goto('https://accounts.google.com/ServiceLogin?continue=https://meet.google.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3000);
    console.log(`[GoogleLogin] Página de login carregada: ${page.url()}`);

    // Preencher email
    const emailInput = await page.waitForSelector('input#identifierId, input[type="email"]', { state: 'visible', timeout: 15000 });
    await emailInput.fill(email);
    await page.keyboard.press('Enter');
    console.log(`[GoogleLogin] E-mail submetido.`);

    // Preencher senha
    const pwdInput = await page.waitForSelector('input[type="password"], input[name="Passwd"]', { state: 'visible', timeout: 15000 });
    await pwdInput.fill(password);
    await page.keyboard.press('Enter');
    console.log(`[GoogleLogin] Senha submetida. Aguardando redirecionamento ou confirmação...`);
    await page.waitForTimeout(6000);

    await context.storageState({ path: statePath });
    console.log(`[GoogleLogin] Estado salvo em ${statePath}. URL atual: ${page.url()}`);
  } catch (err) {
    console.error(`[GoogleLogin Erro]:`, err.message);
  }
}

module.exports = { MeetBot, performGoogleLogin };
