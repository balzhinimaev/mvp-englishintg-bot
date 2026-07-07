import { Context, Telegraf } from 'telegraf';
import express, { Request, Response, NextFunction } from 'express';
import { config } from './config';
import { ApiService } from './api';
import { parsePayload, createStartAppParam, createMiniAppLink, hasValidUtm, logger, escapeHtml } from './utils';
import { LeadData, UserStartLog, PaymentLog, PaymentLogRequest, PaymentCreationLog, PaymentCreationLogRequest } from './types';
import { ChannelLogger } from './channel-logger';
import { authenticateApiKey, requirePaymentLogging } from './auth-middleware';

const bot = new Telegraf<Context>(config.BOT_TOKEN);

// Инициализация канального логгера
const channelLogger = new ChannelLogger(bot);

// Инициализация Express сервера
const app = express();
app.use(express.json({ limit: '2mb' })); // безопаснее для больших апдейтов

// Лёгкий in-memory rate limiter для /bot-api/* (до auth): max 60 req/мин с одного IP.
// Без внешних зависимостей; окно фиксированное, счётчики в памяти.
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 60;
const rateLimitBuckets = new Map<string, { count: number; windowStart: number }>();

function botApiRateLimiter(req: Request, res: Response, next: NextFunction): void {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const bucket = rateLimitBuckets.get(ip);

  if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
    rateLimitBuckets.set(ip, { count: 1, windowStart: now });

    // Периодическая чистка устаревших бакетов, чтобы Map не рос бесконечно
    if (rateLimitBuckets.size > 10_000) {
      for (const [key, b] of rateLimitBuckets) {
        if (now - b.windowStart >= RATE_LIMIT_WINDOW_MS) {
          rateLimitBuckets.delete(key);
        }
      }
    }

    next();
    return;
  }

  bucket.count++;
  if (bucket.count > RATE_LIMIT_MAX_REQUESTS) {
    logger.warn('Rate limit exceeded for /bot-api', { ip, count: bucket.count });
    res.status(429).json({
      success: false,
      error: 'Too many requests',
    });
    return;
  }

  next();
}

app.use('/bot-api', botApiRateLimiter);

// Защищенный эндпоинт для логирования платежей
app.post('/bot-api/payment-log', authenticateApiKey, requirePaymentLogging, async (req, res) => {
  try {
    const paymentData: PaymentLogRequest = req.body;

    // Логируем только идентификаторы — полный body содержит PII
    logger.info('Received payment log request', {
      userId: paymentData.userId,
      paymentId: paymentData.paymentId,
      amount: paymentData.amount,
    });
    
    // Валидация обязательных полей
    if (!paymentData.userId || !paymentData.paymentId || !paymentData.amount || !paymentData.currency || !paymentData.registrationTime || !paymentData.paymentTime) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: userId, paymentId, amount, currency, registrationTime, paymentTime'
      });
    }

    // Парсинг дат
    const registrationTime = new Date(paymentData.registrationTime);
    const paymentTime = new Date(paymentData.paymentTime);
    
    // Валидация дат
    if (isNaN(registrationTime.getTime()) || isNaN(paymentTime.getTime())) {
      return res.status(400).json({
        success: false,
        error: 'Invalid date format. Use ISO 8601 format'
      });
    }

    // Вычисление времени до платежа
    const timeToPayment = paymentTime.getTime() - registrationTime.getTime();
    
    if (timeToPayment < 0) {
      return res.status(400).json({
        success: false,
        error: 'Payment time cannot be before registration time'
      });
    }

    // Создание объекта для логирования
    const paymentLog: PaymentLog = {
      userId: paymentData.userId,
      username: paymentData.username,
      firstName: paymentData.firstName,
      lastName: paymentData.lastName,
      paymentId: paymentData.paymentId,
      amount: paymentData.amount,
      currency: paymentData.currency,
      registrationTime,
      paymentTime,
      timeToPayment,
      product: paymentData.product,
      tariffName: paymentData.tariffName,
      utm: paymentData.utm,
      promoId: paymentData.promoId,
    };

    // Асинхронно отправляем лог в канал
    channelLogger.logPayment(paymentLog).catch((error: any) => {
      logger.error('Failed to log payment to channel', { 
        userId: paymentData.userId, 
        paymentId: paymentData.paymentId,
        error: error.message 
      });
    });

    // Отправляем уведомление пользователю в Telegram
    const tariffName = escapeHtml(paymentData.tariffName || 'ваша подписка');
    const notificationMessage =
      `✅ Платеж успешно обработан!\n\n` +
      `Подписка «<b>${tariffName}</b>» активирована.\n\n` +
      `💰 Сумма: ${paymentData.amount} ${paymentData.currency}\n\n` +
      `Если возникнут вопросы по платежу — команда /paysupport.`;

    // Асинхронно отправляем уведомление, не блокируем ответ API
    bot.telegram.sendMessage(paymentData.userId, notificationMessage, {
      parse_mode: 'HTML',
    }).catch((error: any) => {
      logger.error('Failed to send payment notification to user', {
        userId: paymentData.userId,
        paymentId: paymentData.paymentId,
        error: error.message,
      });
      // Не блокируем успешный ответ API, даже если уведомление не отправилось
    });

    logger.info('Payment log request processed', {
      userId: paymentData.userId,
      paymentId: paymentData.paymentId,
      amount: paymentData.amount,
      timeToPayment: timeToPayment,
      product: paymentData.product,
      tariffName: paymentData.tariffName,
    });

    return res.json({
      success: true,
      message: 'Payment logged successfully',
      data: {
        userId: paymentData.userId,
        paymentId: paymentData.paymentId,
        timeToPayment: timeToPayment,
      }
    });

  } catch (error: any) {
    logger.error('Error processing payment log request', {
      error: error.message,
      stack: error.stack,
    });

    channelLogger.logError({
      message: error.message,
      stack: error.stack,
      context: 'payment-log',
    }).catch(() => {});

    return res.status(500).json({
      success: false,
      error: 'Internal server error'
    });
  }
});

// Отправка пуш-сообщения пользователю (реактивационные напоминания от API).
// Текст приходит от нашего доверенного API — уже с HTML; дополнительно не экранируем.
app.post('/bot-api/send-message', authenticateApiKey, async (req, res) => {
  try {
    const { userId, text, buttonText, deepLink } = req.body as {
      userId?: number;
      text?: string;
      buttonText?: string;
      deepLink?: string;
    };

    if (!userId || !text) {
      return res.status(400).json({ success: false, error: 'Missing required fields: userId, text' });
    }

    // deepLink → t.me/<bot>?startapp=<param> (открывает Mini App с start_param);
    // без него — обычная web_app кнопка на корень приложения.
    const label = buttonText || '🚀 Открыть приложение';
    const button = deepLink
      ? { text: label, url: createMiniAppLink(config.BOT_USERNAME, deepLink) }
      : { text: label, web_app: { url: config.MINI_APP_URL } };

    try {
      await bot.telegram.sendMessage(userId, text, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [[button]] },
      });
      return res.json({ success: true, delivered: true });
    } catch (err: any) {
      // 403 = пользователь заблокировал бота: это не ошибка эндпоинта
      const code = err?.response?.error_code;
      const delivered = false;
      if (code === 403) {
        logger.info('Push not delivered — user blocked bot', { userId });
      } else {
        logger.warn('Push send failed', { userId, error: err?.message, code });
      }
      return res.json({ success: true, delivered });
    }
  } catch (error: any) {
    logger.error('Error in /bot-api/send-message', { error: error.message });
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// Health check endpoint
app.get('/bot-api/health', (req, res) => {
  res.json({
    success: true,
    message: 'Bot is running',
    timestamp: new Date().toISOString(),
    paymentLoggingEnabled: config.PAYMENT_LOG_ENABLED,
  });
});

// Эндпоинт для логирования создания платежа (когда пользователь нажал на тариф)
app.post('/bot-api/payment-creation-log', authenticateApiKey, requirePaymentLogging, async (req, res) => {
  try {
    const paymentCreationData: PaymentCreationLogRequest = req.body;

    // Логируем только идентификаторы — полный body содержит PII
    logger.info('Received payment creation log request', {
      userId: paymentCreationData.userId,
      paymentId: paymentCreationData.paymentId,
      amount: paymentCreationData.amount,
    });
    
    // Валидация обязательных полей
    if (!paymentCreationData.userId || !paymentCreationData.paymentId || !paymentCreationData.amount || !paymentCreationData.currency) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: userId, paymentId, amount, currency'
      });
    }

    // Валидация новых обязательных полей (lastName не требуем — у многих его нет в Telegram)
    if (!paymentCreationData.firstName || !paymentCreationData.tariffName || !paymentCreationData.product || !paymentCreationData.paymentCreationDate) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: firstName, tariffName, product, paymentCreationDate'
      });
    }

    // Валидация типа продукта
    const validProducts = ['monthly', 'quarterly', 'yearly'];
    if (!validProducts.includes(paymentCreationData.product)) {
      return res.status(400).json({
        success: false,
        error: `Invalid product. Must be one of: ${validProducts.join(', ')}`
      });
    }

    // Парсинг дат
    const paymentCreationDate = new Date(paymentCreationData.paymentCreationDate);
    let userRegistrationDate: Date | undefined;
    
    if (paymentCreationData.userRegistrationDate) {
      userRegistrationDate = new Date(paymentCreationData.userRegistrationDate);
      if (isNaN(userRegistrationDate.getTime())) {
        return res.status(400).json({
          success: false,
          error: 'Invalid userRegistrationDate format. Use ISO 8601 format'
        });
      }
    }

    if (isNaN(paymentCreationDate.getTime())) {
      return res.status(400).json({
        success: false,
        error: 'Invalid paymentCreationDate format. Use ISO 8601 format'
      });
    }

    // Создание объекта для логирования
    const paymentCreationLog: PaymentCreationLog = {
      userId: paymentCreationData.userId,
      username: paymentCreationData.username,
      firstName: paymentCreationData.firstName,
      lastName: paymentCreationData.lastName,
      paymentId: paymentCreationData.paymentId,
      amount: paymentCreationData.amount,
      currency: paymentCreationData.currency,
      tariffName: paymentCreationData.tariffName,
      product: paymentCreationData.product,
      timestamp: paymentCreationDate, // Используем paymentCreationDate как timestamp
      paymentCreationDate: paymentCreationDate,
      userRegistrationDate: userRegistrationDate,
      utm: paymentCreationData.utm,
      promoId: paymentCreationData.promoId,
    };
    
    // Асинхронно отправляем лог в канал
    channelLogger.logPaymentCreation(paymentCreationLog).catch((error: any) => {
      logger.error('Failed to log payment creation to channel', { 
        userId: paymentCreationData.userId, 
        paymentId: paymentCreationData.paymentId,
        error: error.message 
      });
    });

    logger.info('Payment creation log request processed', {
      userId: paymentCreationData.userId,
      paymentId: paymentCreationData.paymentId,
      amount: paymentCreationData.amount,
      tariffName: paymentCreationData.tariffName,
      product: paymentCreationData.product,
      paymentCreationDate: paymentCreationDate.toISOString(),
      userRegistrationDate: userRegistrationDate?.toISOString(),
    });

    return res.json({
      success: true,
      message: 'Payment creation logged successfully',
      data: {
        userId: paymentCreationData.userId,
        paymentId: paymentCreationData.paymentId,
        amount: paymentCreationData.amount,
        tariffName: paymentCreationData.tariffName,
        product: paymentCreationData.product,
      }
    });

  } catch (error: any) {
    logger.error('Error processing payment creation log request', {
      error: error.message,
      stack: error.stack,
    });

    channelLogger.logError({
      message: error.message,
      stack: error.stack,
      context: 'payment-creation-log',
    }).catch(() => {});

    return res.status(500).json({
      success: false,
      error: 'Internal server error'
    });
  }
});

// Middleware для логирования
bot.use((ctx, next) => {
  const user = ctx.from;
  const messageText = ctx.message && 'text' in ctx.message ? ctx.message.text : 'non-text';
  
  logger.info('Received message', {
    userId: user?.id,
    username: user?.username,
    firstName: user?.first_name,
    messageText,
  });
  
  return next();
});

// Команда для поддержки по платежам (обязательна согласно требованиям Telegram)
bot.use(async (ctx, next) => {
  if (ctx.message && 'text' in ctx.message && ctx.message.text === '/paysupport') {
    const userId = ctx.from?.id;
    
    logger.info('Processing /paysupport command', { userId });
    
    const supportMessage = 
      `🛠 <b>Поддержка по платежам</b>\n\n` +
      `По всем вопросам, связанным с платежами и возвратами, ` +
      `обращайтесь к администратору: @frntdtev\n\n` +
      `При обращении укажите:\n` +
      `• ID платежа\n` +
      `• Описание проблемы\n` +
      `• Дату и время платежа`;

    await ctx.reply(supportMessage, {
      parse_mode: 'HTML'
    });
  } else {
    // Передаем управление дальше для других команд
    return next();
  }
});

// Обработчик команды /start
bot.start(async (ctx) => {
  const startTime = Date.now();
  const userId = ctx.from.id;
  // В Telegraf 4.16 payload команды /start доступен через ctx.payload
  // (ctx.startPayload помечен deprecated)
  const payload = ctx.payload || '';
  
  logger.info('Processing /start command', {
    userId,
    payload,
  });

  try {
    // Парсим payload
    const parsedData = parsePayload(payload);
    const { utm, promoId } = parsedData;
    
    // Отправляем лид в фоне (не блокируем UX)
    const leadData: LeadData = {
      userId,
      utm,
      promoId,
    };
    
    // Асинхронно отправляем лид, не ждем результата
    ApiService.sendLead(leadData).catch((error) => {
      logger.error('Failed to send lead', { userId, error: error.message });
    });

    // Логируем старт пользователя в канал
    const userStartLog: UserStartLog = {
      userId,
      username: ctx.from.username,
      firstName: ctx.from.first_name,
      lastName: ctx.from.last_name,
      languageCode: ctx.from.language_code,
      utm,
      promoId,
      timestamp: new Date(),
    };
    
    // Асинхронно отправляем лог в канал, не ждем результата
    channelLogger.logUserStart(userStartLog).catch((error: any) => {
      logger.error('Failed to log user start to channel', { userId, error: error.message });
    });

    // Создаем кнопку для Mini App
    let keyboard;
    
    if (config.MINI_APP_STARTAPP_ENABLED && hasValidUtm(utm)) {
      // Используем startapp deep link (предпочтительный вариант)
      const startAppParam = createStartAppParam(utm, promoId);
      const miniAppUrl = createMiniAppLink(config.BOT_USERNAME, startAppParam);
      
      keyboard = {
        inline_keyboard: [[
          {
            text: '🚀 Открыть приложение',
            url: miniAppUrl,
          }
        ]]
      };
      
      logger.info('Created startapp link', {
        userId,
        startAppParam,
        url: miniAppUrl,
      });
      
    } else {
      // Fallback: обычная WebApp кнопка
      keyboard = {
        inline_keyboard: [[
          {
            text: '🚀 Открыть приложение',
            web_app: {
              url: config.MINI_APP_URL,
            }
          }
        ]]
      };
      
      logger.info('Created webapp button', {
        userId,
        url: config.MINI_APP_URL,
      });
    }

    // Отправляем приветственное сообщение
    const welcomeMessage = 
      `Добро пожаловать в <b>English in TG</b>!\n\n` +
      `Изучайте английский через короткие уроки и практику прямо в Telegram Mini App.\n\n` +
      `Нажмите кнопку ниже, чтобы открыть приложение:`;

    // Log the exact keyboard payload before sending to help diagnose BUTTON_URL_INVALID
    logger.info('Sending welcome message with keyboard', {
      userId,
      keyboardPreview: JSON.stringify(keyboard).substring(0, 1000),
    });

    await ctx.reply(welcomeMessage, {
      reply_markup: keyboard,
      parse_mode: 'HTML',
    });
    
    const processingTime = Date.now() - startTime;
    logger.info('Successfully processed /start', {
      userId,
      processingTime,
      hasUtm: hasValidUtm(utm),
    });

  } catch (error: any) {
    logger.error('Error processing /start', {
      userId,
      error: error.message,
      stack: error.stack,
    });
    
    // Отправляем базовое сообщение даже при ошибке
    // Log the fallback keyboard before sending
    const fallbackKeyboard = {
      inline_keyboard: [[
        {
          text: '🚀 Открыть приложение',
          web_app: { url: config.MINI_APP_URL }
        }
      ]]
    };

    logger.info('Sending fallback welcome message with keyboard', {
      userId,
      keyboardPreview: JSON.stringify(fallbackKeyboard).substring(0, 1000),
    });

    await ctx.reply(
      'Добро пожаловать! Произошла техническая ошибка, но приложение можно открыть по кнопке ниже:',
      {
        reply_markup: fallbackKeyboard,
      }
    );
  }
});

// Обработчик команды /help
bot.help(async (ctx) => {
  const userId = ctx.from.id;
  
  logger.info('Processing /help command', { userId });
  
  const helpMessage =
    `ℹ️ <b>Помощь</b>\n\n` +
    `Этот бот открывает Mini App для изучения английского языка.\n\n` +
    `<b>Команды:</b>\n` +
    `• /start — открыть приложение\n` +
    `• /help — показать эту справку\n` +
    `• /paysupport — поддержка по платежам и возвратам\n\n` +
    `Нажмите кнопку ниже, чтобы открыть приложение:`;

  await ctx.reply(helpMessage, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [[
        {
          text: '🚀 Открыть приложение',
          web_app: { url: config.MINI_APP_URL }
        }
      ]]
    }
  });
});

// Обработчик сообщений (включая invoice)
bot.on('message', async (ctx) => {
  const userId = ctx.from.id;
  
  // Проверяем, есть ли в сообщении информация об инвойсе
  if ('invoice' in ctx.message) {
    logger.info('Received invoice message', {
      userId,
      invoice: ctx.message.invoice
    });
    
    // Здесь можно добавить дополнительную обработку инвойса
    // Например, логирование или уведомления
  }
  
  // Проверяем, является ли это текстовым сообщением
  if ('text' in ctx.message) {
    const messageText = ctx.message.text;
    
    logger.info('Unknown text message received', { userId, messageText });
    
    await ctx.reply(
      'Используйте /start для начала работы или /help для получения справки.',
      {
        reply_markup: {
          inline_keyboard: [[
            {
              text: '🚀 Открыть приложение',
              web_app: { url: config.MINI_APP_URL }
            }
          ]]
        }
      }
    );
  } else {
    // Для не-текстовых сообщений отвечаем тем же fallback — иначе бот выглядит «зависшим»
    logger.info('Unknown non-text message received', {
      userId,
      messageType: Object.keys(ctx.message).join(', ')
    });

    await ctx.reply(
      'Я понимаю только команды. Используйте /start для начала работы или /help для справки.',
      {
        reply_markup: {
          inline_keyboard: [[
            {
              text: '🚀 Открыть приложение',
              web_app: { url: config.MINI_APP_URL }
            }
          ]]
        }
      }
    );
  }
});

// Обработка ошибок
bot.catch((err, ctx) => {
  const error = err instanceof Error ? err : new Error(String(err));

  logger.error('Bot error', {
    userId: ctx.from?.id,
    error: error.message,
    stack: error.stack,
  });

  // Репортим критичную ошибку в лог-канал (best-effort, с троттлингом внутри)
  channelLogger.logError({
    message: error.message,
    stack: error.stack,
    context: 'bot.catch',
    userId: ctx.from?.id,
  }).catch(() => {});

  // Best-effort ответ пользователю — тишина при ошибке хуже честного сообщения
  ctx.reply('Что-то пошло не так. Попробуйте ещё раз: /start').catch(() => {});
});

// Меню команд и постоянная кнопка входа в Mini App.
// Без setMyCommands меню «/» в клиенте пустое, без Menu Button у пользователя
// нет постоянной точки входа в приложение, если он промотал приветствие.
async function setupBotUi(): Promise<void> {
  try {
    await bot.telegram.setMyCommands([
      { command: 'start', description: 'Открыть приложение' },
      { command: 'help', description: 'Справка' },
      { command: 'paysupport', description: 'Поддержка по платежам' },
    ]);

    await bot.telegram.setChatMenuButton({
      menuButton: {
        type: 'web_app',
        text: 'Учиться',
        web_app: { url: config.MINI_APP_URL },
      },
    });

    logger.info('Bot commands menu and menu button configured');
  } catch (error: any) {
    logger.error('Failed to configure bot commands/menu button', { error: error.message });
  }
}

// Функция для запуска бота
async function startBot() {
  // HTTP-сервер и режим работы бота — нужны для graceful shutdown
  let server: import('http').Server | undefined;
  let isWebhookMode = false;
  try {
    // Проверяем подключение к API
    const apiHealthy = await ApiService.healthCheck();
    if (!apiHealthy) {
      logger.warn('API health check failed, continuing anyway');
    } else {
      logger.info('API health check passed');
    }

    // Проверяем подключение к каналу логов
    if (channelLogger.isLoggerEnabled()) {
      const channelHealthy = await channelLogger.testChannel();
      if (!channelHealthy) {
        logger.warn('Channel test failed, channel logging may not work');
      } else {
        logger.info('Channel test passed, logging enabled');
      }
    } else {
      logger.info('Channel logging disabled');
    }

    // Меню команд и Menu Button не зависят от режима (webhook/polling)
    await setupBotUi();

    if (process.env.NODE_ENV === 'production') {
      // В продакшене используем webhook
      const webhookUrl = process.env.WEBHOOK_URL;
      if (!webhookUrl) {
        throw new Error('WEBHOOK_URL is required in production');
      }

      // Нормализуем URL и path
      const path = config.WEBHOOK_PATH.startsWith('/')
        ? config.WEBHOOK_PATH
        : `/${config.WEBHOOK_PATH}`;
      const fullWebhookUrl = `${webhookUrl.replace(/\/+$/, '')}${path}`;

      // Секрет для Bot API (проверка заголовка x-telegram-bot-api-secret-token)
      const secretToken = process.env.TELEGRAM_SECRET_TOKEN;
      if (!secretToken) {
        logger.warn('TELEGRAM_SECRET_TOKEN is not set — webhook secret validation disabled');
      }

      isWebhookMode = true;

      // Подключаем middleware Telegraf для вебхука.
      // Встроенная проверка secretToken сама вернёт 403 на неверный секрет.
      app.use(bot.webhookCallback(path, secretToken ? { secretToken } : undefined));

      // Стартуем сервер, а уже потом выставляем webhook
      server = app.listen(config.PORT, async () => {
        logger.info('Express server started', { port: config.PORT });

        // Пытаемся установить webhook с ретраями
        const setWebhookWithRetry = async (retries = 5, delay = 10000): Promise<boolean> => {
          for (let attempt = 1; attempt <= retries; attempt++) {
            try {
              await bot.telegram.setWebhook(
                fullWebhookUrl,
                secretToken ? { secret_token: secretToken } : undefined
              );
              logger.info('Webhook set successfully', { url: fullWebhookUrl, attempt });
              return true;
            } catch (err: any) {
              logger.error('Failed to set webhook', { 
                error: err.message, 
                attempt, 
                maxRetries: retries,
                nextRetryIn: attempt < retries ? `${delay/1000}s` : 'no more retries'
              });
              
              if (attempt < retries) {
                await new Promise(resolve => setTimeout(resolve, delay));
              }
            }
          }
          return false;
        };
        
        const webhookSet = await setWebhookWithRetry();
        if (!webhookSet) {
          logger.error('Failed to set webhook after all retries. Bot will continue running but may not receive updates.');
          // НЕ вызываем process.exit(1), чтобы бот продолжал работать
          // и можно было исправить проблему без перезапуска
        }
      });

      server.on('error', (err: NodeJS.ErrnoException) => {
        logger.error('HTTP server error', {
          error: err.message,
          code: err.code,
          port: config.PORT,
        });
      });

      logger.info('Bot started with webhook', { port: config.PORT });

    } else {
      // В разработке используем long polling
      await bot.telegram.deleteWebhook().catch(() => {});
      logger.info('Webhook removed for development');

      server = app.listen(config.PORT, () => {
        logger.info('Express server started', { port: config.PORT });
      });

      server.on('error', (err: NodeJS.ErrnoException) => {
        logger.error('HTTP server error', {
          error: err.message,
          code: err.code,
          port: config.PORT,
        });
      });

      await bot.launch();
      logger.info('Bot started with long polling');
    }

    logger.info('Bot successfully started', {
      username: config.BOT_USERNAME,
      apiUrl: config.API_BASE_URL,
      miniAppUrl: config.MINI_APP_URL,
    });

    // Graceful shutdown
    const shutdown = (signal: string) => {
      logger.info('Received shutdown signal, stopping gracefully', { signal });

      // В webhook-режиме bot.launch() не вызывался, поэтому bot.stop()
      // бросит 'Bot is not running!'. Останавливаем только в polling-режиме.
      if (!isWebhookMode) {
        try {
          bot.stop(signal);
        } catch (err: any) {
          logger.warn('bot.stop() failed during shutdown', { error: err.message });
        }
      }

      // Корректно закрываем HTTP-сервер Express
      if (server) {
        server.close(() => {
          logger.info('HTTP server closed');
          process.exit(0);
        });
      } else {
        process.exit(0);
      }
    };

    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));

  } catch (error: any) {
    logger.error('Failed to start bot', {
      error: error.message,
      stack: error.stack,
    });
    process.exit(1);
  }
}

// Запускаем бота
startBot();
