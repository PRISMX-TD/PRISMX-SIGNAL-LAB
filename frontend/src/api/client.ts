// REST 客户端封装 / REST client wrapper

// 按业务分成几个文件，外面照旧从这里取 / split by domain; importers keep using this module
export { getToken, setToken, clearToken, setUnauthorizedHandler, setAccountDisabledHandler, ABORT_ERROR_NAME, ApiHttpError, hasHttpResponse, isAbortError, HEADERS_GATE_MS, IDEMPOTENT_RETRY_DELAY_MS } from './client/http'
export type { ApiRequestInit } from './client/http'
export { storeRef, readRefs, readRef, clearRef } from './client/referral'
export { authApi, accountApi, bridgeVersionApi, eaApi, gatewayApi, userApi, notificationApi, gamificationApi, competitionApi, ticketApi, personaApi, luckyApi, shareApi, announcementApi, pushApi } from './client/account'
export type { NotifPrefsPayload } from './client/account'
export { signalApi, simulateApi, trendApi, quoteApi, bootstrapApi, symbolApi, chartApi, orderApi, strategyApi, econApi, fundamentalsApi, sentimentApi, manualStrategyApi } from './client/market'
export type { BootstrapResponse } from './client/market'
export { adminApi, automationApi, countTicketsOrList, pageParticipants } from './client/admin'
export type { TicketFilter } from './client/admin'
export { paymentApi, siteApi, inviteApi, agentApi } from './client/billing'
export { opsApi, supportApi, adminSupportApi } from './client/desk'
export { API_BASE } from './apiBase'
