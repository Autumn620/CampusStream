package com.campusstream.android.protocol

data class LocalizedDisconnectInfo(
    val code: String,
    val title: String,
    val message: String,
    val isRevoked: Boolean = false,
    val canRetry: Boolean = true,
    val suggestNetworkDiag: Boolean = false,
    val suggestRescanPair: Boolean = false,
)

/**
 * Translates server disconnect reason codes and auth error codes into plain-Chinese
 * student-friendly cards and action hints.
 */
object DisconnectReasonLocalizer {

    fun localize(rawCodeOrReason: String?, fallbackMessage: String = ""): LocalizedDisconnectInfo {
        val raw = rawCodeOrReason?.trim().orEmpty()
        val upper = raw.uppercase()

        return when {
            upper == "DEVICE_REVOKED" ||
                upper == "ERR_DEVICE_REVOKED" ||
                upper == "ERR_INVALID_DEVICE_TOKEN" -> LocalizedDisconnectInfo(
                code = if (upper == "ERR_INVALID_DEVICE_TOKEN") upper else "DEVICE_REVOKED",
                title = "此手机已被电脑端取消信任",
                message = "电脑端已移除本机的免密信任授权（或本地凭证已失效）。请重新扫描电脑上的新配对二维码进行授权。",
                isRevoked = true,
                canRetry = false,
                suggestNetworkDiag = false,
                suggestRescanPair = true,
            )

            upper == "ERR_FIXED_PIN_DISABLED" -> LocalizedDisconnectInfo(
                code = upper,
                title = "电脑端未开启固定 PIN 登录",
                message = "为保障安全，电脑端仅接受 5 分钟一次性配对码与主机确认。请扫描电脑二维码或输入最新配对码。",
                canRetry = false,
                suggestRescanPair = true,
            )

            upper == "HOST_STOPPED" -> LocalizedDisconnectInfo(
                code = "HOST_STOPPED",
                title = "电脑端已停止共享",
                message = "被控端电脑主动关闭了远程共享服务。如需继续控制，请在电脑端重新开启共享后重试。",
                canRetry = true,
            )

            upper == "KICKED_BY_HOST" -> LocalizedDisconnectInfo(
                code = "KICKED_BY_HOST",
                title = "电脑端已主动断开连接",
                message = "电脑端点击了「一键断开当前控制」或结束了本次远控会话。",
                canRetry = true,
            )

            upper == "AUTH_LOCKED" || upper == "ERR_AUTH_LOCKED" -> LocalizedDisconnectInfo(
                code = "AUTH_LOCKED",
                title = "验证失败次数过多，已暂时锁定",
                message = fallbackMessage.ifBlank { "配对验证失败次数过多，电脑端已临时锁定接入，请稍等片刻后重试。" },
                canRetry = false,
            )

            upper == "HOST_SLEEP" -> LocalizedDisconnectInfo(
                code = "HOST_SLEEP",
                title = "电脑已进入休眠或离线",
                message = "被控端电脑当前处于休眠/锁屏节能状态，网络暂时离线。如果主机支持网线唤醒，可返回列表点击「唤醒电脑」。",
                canRetry = true,
            )

            upper == "UDP_BLOCKED" -> LocalizedDisconnectInfo(
                code = "UDP_BLOCKED",
                title = "校园网阻断了 UDP 媒体通道",
                message = "当前校园 Wi-Fi 拦截了 UDP 48444 端口，建议切换为「校园网兼容通道 (WSS)」或检查无线隔离设置。",
                canRetry = true,
                suggestNetworkDiag = true,
            )

            upper == "PAIR_REJECTED" || upper == "ERR_PAIR_REJECTED" -> LocalizedDisconnectInfo(
                code = "PAIR_REJECTED",
                title = "电脑端拒绝了此次配对请求",
                message = "电脑桌面前台未同意本次控制请求，请在电脑旁确认后再试。",
                canRetry = false,
                suggestRescanPair = true,
            )

            upper == "PAIR_TIMEOUT" || upper == "ERR_PAIR_TIMEOUT" -> LocalizedDisconnectInfo(
                code = "PAIR_TIMEOUT",
                title = "等待电脑端确认超时",
                message = "30 秒内电脑端未点击「允许」，本次一次性配对已超时。请重新发起连接并在电脑端点击允许。",
                canRetry = true,
                suggestRescanPair = true,
            )

            upper == "ERR_INVALID_PAIR_CODE" || upper == "ERR_PAIR_CODE_EXPIRED" -> LocalizedDisconnectInfo(
                code = upper,
                title = "一次性配对码已失效或已过期",
                message = fallbackMessage.ifBlank { "5 分钟一次性配对码仅可使用一次且已失效，请刷新电脑端二维码后重新扫码。" },
                canRetry = false,
                suggestRescanPair = true,
            )

            upper == "ERR_INVALID_PIN" || upper == "ERR_PIN_EXPIRED" -> LocalizedDisconnectInfo(
                code = upper,
                title = if (upper == "ERR_PIN_EXPIRED") "配对码已过期" else "配对码 / PIN 不正确",
                message = fallbackMessage.ifBlank { "请核对电脑端显示的最新配对码后重试，或直接重新扫码。" },
                canRetry = false,
                suggestRescanPair = true,
            )

            upper.contains("CERT_MISMATCH") -> LocalizedDisconnectInfo(
                code = "CERT_MISMATCH",
                title = "电脑安全证书已变更",
                message = "检测到电脑端 TLS 指纹变化，请确认是否信任新证书或重新扫码配对。",
                canRetry = false,
                suggestRescanPair = true,
            )

            else -> {
                val msg = fallbackMessage.ifBlank { raw.ifBlank { "与电脑端的连接已断开" } }
                val mayBeNetwork = msg.contains("timeout", ignoreCase = true) ||
                    msg.contains("timed out", ignoreCase = true) ||
                    msg.contains("unreachable", ignoreCase = true) ||
                    msg.contains("refused", ignoreCase = true) ||
                    msg.contains("reset", ignoreCase = true) ||
                    msg.contains("网络", ignoreCase = true)
                LocalizedDisconnectInfo(
                    code = upper.ifEmpty { "DISCONNECTED" },
                    title = "连接已断开",
                    message = msg,
                    canRetry = true,
                    suggestNetworkDiag = mayBeNetwork,
                )
            }
        }
    }
}
