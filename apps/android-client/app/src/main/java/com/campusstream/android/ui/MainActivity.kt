package com.campusstream.android.ui

import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.text.InputType
import android.view.LayoutInflater
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import com.campusstream.android.R
import com.campusstream.android.network.LanMdnsDiscovery
import com.campusstream.android.network.UdpWakeSender
import com.campusstream.android.protocol.PairingUriParser
import com.campusstream.android.storage.DeviceStore
import com.campusstream.android.storage.SavedHostDevice
import com.campusstream.android.storage.StreamSettings
import com.campusstream.android.storage.StreamSettingsStore
import com.google.android.material.button.MaterialButton
import com.google.android.material.materialswitch.MaterialSwitch
import com.google.android.material.textfield.TextInputEditText
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var store: DeviceStore
    private lateinit var settingsStore: StreamSettingsStore
    private lateinit var inputHost: TextInputEditText
    private lateinit var inputPort: TextInputEditText
    private lateinit var inputPin: TextInputEditText
    private lateinit var inputName: TextInputEditText
    private lateinit var switchPreferUdp: MaterialSwitch
    private lateinit var txtProfileSummary: TextView
    private lateinit var devicesContainer: LinearLayout
    private lateinit var txtEmptyDevices: TextView
    private lateinit var btnToggleManual: TextView
    private lateinit var layoutManualFields: View
    private lateinit var btnRefreshLan: TextView

    private val bgExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "CampusHomeNet").apply { isDaemon = true }
    }

    private var pendingHostId: String = ""
    private var pendingPairCode: String = ""
    private var pendingIsV1Pin: Boolean = false
    private var pendingMac: String = ""
    private var pendingCertSha256: String = ""
    private var pendingUdpPort: Int = 48444
    private var pendingUriHost: String = ""
    private var manualExpanded: Boolean = true
    private var scanningLan: Boolean = false
    private val onlineSavedIds = HashSet<String>()

    private val qrLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result.contents
        if (raw.isNullOrBlank()) return@registerForActivityResult
        applyAndLaunchFromUri(raw, autoLaunch = true)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        store = DeviceStore(this)
        settingsStore = StreamSettingsStore(this)
        inputHost = findViewById(R.id.input_host)
        inputPort = findViewById(R.id.input_port)
        inputPin = findViewById(R.id.input_pin)
        inputName = findViewById(R.id.input_name)
        switchPreferUdp = findViewById(R.id.switch_prefer_udp)
        txtProfileSummary = findViewById(R.id.txt_profile_summary)
        devicesContainer = findViewById(R.id.devices_container)
        txtEmptyDevices = findViewById(R.id.txt_empty_devices)
        btnToggleManual = findViewById(R.id.btn_toggle_manual_connect)
        layoutManualFields = findViewById(R.id.layout_manual_connect_fields)
        btnRefreshLan = findViewById(R.id.btn_refresh_lan_hosts)

        syncSettingsToHomeUi()

        manualExpanded = store.list().isEmpty()
        updateManualSectionVisibility()

        btnToggleManual.setOnClickListener {
            manualExpanded = !manualExpanded
            updateManualSectionVisibility()
        }

        btnRefreshLan.setOnClickListener {
            refreshLanOnlineStatus(showToast = true)
        }

        findViewById<MaterialButton>(R.id.btn_global_settings).setOnClickListener {
            showGlobalSettingsModal()
        }

        findViewById<MaterialButton>(R.id.btn_scan_qr).setOnClickListener {
            val opts = ScanOptions()
                .setPrompt("对准电脑端 CampusStream 二维码")
                .setBeepEnabled(false)
                .setOrientationLocked(false)
            qrLauncher.launch(opts)
        }

        findViewById<MaterialButton>(R.id.btn_paste_uri).setOnClickListener {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clipText = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString().orEmpty()
            if (clipText.isBlank()) {
                Toast.makeText(this, "剪贴板为空，请先复制 campusrdp:// 配对链接", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            applyAndLaunchFromUri(clipText, autoLaunch = false)
        }

        findViewById<MaterialButton>(R.id.btn_connect).setOnClickListener {
            val host = inputHost.text?.toString()?.trim().orEmpty()
            val port = inputPort.text?.toString()?.trim()?.toIntOrNull() ?: 48443
            val code = inputPin.text?.toString()?.trim().orEmpty()
            val name = inputName.text?.toString()?.trim().orEmpty()

            if (host.isEmpty()) {
                Toast.makeText(this, "请输入电脑校园网 IP 地址", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            if (PairingUriParser.isDisallowedCampusIp(host)) {
                Toast.makeText(this, "已拦截虚拟/代理地址 ($host)，请填写校园网物理 IP", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            val savedMatch = store.findMatching(
                hostId = if (host == pendingUriHost) pendingHostId else null,
                host = host,
                httpsPort = port,
            )
            val canUseSavedTrust = savedMatch?.isTrusted == true && code.isEmpty()
            if (!canUseSavedTrust && code.length < 4) {
                Toast.makeText(this, "请输入电脑端 6 位一次性配对码 / PIN", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            val useUdp = switchPreferUdp.isChecked
            settingsStore.update { it.copy(preferUdp = useUdp) }

            val isPending = host == pendingUriHost
            val resolvedHostId = if (isPending && pendingHostId.isNotEmpty()) pendingHostId else savedMatch?.hostId.orEmpty()
            val resolvedCert = if (isPending && pendingCertSha256.isNotEmpty()) pendingCertSha256 else savedMatch?.certSha256.orEmpty()
            val resolvedUdp = if (isPending) pendingUdpPort else (savedMatch?.udpPort ?: 48444)
            val resolvedMac = if (isPending && pendingMac.isNotEmpty()) pendingMac else savedMatch?.mac.orEmpty()
            val resolvedDeviceId = savedMatch?.deviceId?.takeIf { it.isNotBlank() } ?: store.getOrCreateClientDeviceId()
            val resolvedDeviceToken = if (code.isEmpty()) savedMatch?.deviceToken.orEmpty() else ""
            val resolvedPairCode = when {
                isPending && pendingIsV1Pin -> ""
                isPending && pendingPairCode.isNotEmpty() && code == pendingPairCode -> pendingPairCode
                else -> code
            }

            launchSession(
                host = host,
                httpsPort = port,
                udpPort = resolvedUdp,
                pin = code,
                pairCode = resolvedPairCode,
                hostId = resolvedHostId,
                deviceId = resolvedDeviceId,
                deviceToken = resolvedDeviceToken,
                mac = resolvedMac,
                certSha256 = resolvedCert,
                deviceName = name.ifEmpty { savedMatch?.name ?: host },
                preferUdp = useUdp,
            )
        }
    }

    override fun onResume() {
        super.onResume()
        syncSettingsToHomeUi()
        renderSavedDevices()
        refreshLanOnlineStatus(showToast = false)
    }

    override fun onDestroy() {
        super.onDestroy()
        bgExecutor.shutdownNow()
    }

    private fun updateManualSectionVisibility() {
        layoutManualFields.visibility = if (manualExpanded) View.VISIBLE else View.GONE
        btnToggleManual.text = if (manualExpanded) {
            "▾ 手动输入 IP 与一次性配对码连接"
        } else {
            "▸ 手动输入 IP 与一次性配对码连接"
        }
    }

    private fun syncSettingsToHomeUi() {
        val s = settingsStore.load()
        switchPreferUdp.isChecked = s.preferUdp
        txtProfileSummary.text = s.plainChineseSummary()
    }

    private fun showGlobalSettingsModal() {
        val contentView = LayoutInflater.from(this).inflate(R.layout.view_stream_settings, null)
        val binder = StreamSettingsBinder(contentView)
        binder.bind(settingsStore.load())

        val padPx = (16 * resources.displayMetrics.density).toInt()
        val scroll = ScrollView(this).apply {
            setPadding(padPx, padPx / 2, padPx, padPx / 2)
            addView(contentView)
        }

        val dialog = AlertDialog.Builder(this)
            .setTitle("画质与连接设置")
            .setView(scroll)
            .setPositiveButton("保存设置") { _, _ ->
                settingsStore.save(binder.readSettings())
                syncSettingsToHomeUi()
                Toast.makeText(this, "已保存画质与连接配置", Toast.LENGTH_SHORT).show()
            }
            .setNeutralButton("恢复默认") { _, _ ->
                settingsStore.save(StreamSettings())
                syncSettingsToHomeUi()
                Toast.makeText(this, "已恢复推荐设置 (1080p60 · 12Mbps)", Toast.LENGTH_SHORT).show()
            }
            .setNegativeButton("取消", null)
            .create()

        dialog.show()
        dialog.window?.setBackgroundDrawableResource(R.drawable.bg_card_dark)
    }

    private fun applyAndLaunchFromUri(raw: String, autoLaunch: Boolean) {
        try {
            val bundle = PairingUriParser.parse(raw)
            if (bundle.isExpired()) {
                Toast.makeText(
                    this,
                    "该配对二维码已过期（超过 5 分钟），请在电脑端刷新后重新扫码",
                    Toast.LENGTH_LONG,
                ).show()
                return
            }
            val ep = bundle.endpoints.first()
            inputHost.setText(ep.ip)
            inputPort.setText(ep.httpsPort.toString())
            inputPin.setText(bundle.authCredential)
            inputName.setText(bundle.hostName)
            pendingHostId = bundle.hostId
            pendingPairCode = bundle.pairCode
            pendingIsV1Pin = !bundle.isV2Pair
            pendingMac = bundle.mac
            pendingCertSha256 = bundle.certSha256
            pendingUdpPort = ep.udpPort
            pendingUriHost = ep.ip

            if (autoLaunch) {
                val useUdp = switchPreferUdp.isChecked
                settingsStore.update { it.copy(preferUdp = useUdp) }
                val saved = store.findMatching(hostId = bundle.hostId, host = ep.ip, httpsPort = ep.httpsPort)
                val deviceId = saved?.deviceId?.takeIf { it.isNotBlank() } ?: store.getOrCreateClientDeviceId()
                launchSession(
                    host = ep.ip,
                    httpsPort = ep.httpsPort,
                    udpPort = ep.udpPort,
                    pin = bundle.pin,
                    pairCode = bundle.pairCode,
                    hostId = bundle.hostId,
                    deviceId = deviceId,
                    deviceToken = "",
                    mac = bundle.mac,
                    certSha256 = bundle.certSha256,
                    deviceName = bundle.hostName,
                    preferUdp = useUdp,
                )
            } else {
                manualExpanded = true
                updateManualSectionVisibility()
                Toast.makeText(this, "已解析主机 ${bundle.hostName} (${ep.ip})", Toast.LENGTH_SHORT).show()
            }
        } catch (e: Exception) {
            Toast.makeText(this, "解析配对码失败: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun launchSession(
        host: String,
        httpsPort: Int,
        udpPort: Int,
        pin: String,
        pairCode: String,
        hostId: String,
        deviceId: String,
        deviceToken: String,
        mac: String,
        certSha256: String,
        deviceName: String,
        preferUdp: Boolean,
    ) {
        val intent = Intent(this, RemoteSessionActivity::class.java).apply {
            putExtra(RemoteSessionActivity.EXTRA_HOST, host)
            putExtra(RemoteSessionActivity.EXTRA_HTTPS_PORT, httpsPort)
            putExtra(RemoteSessionActivity.EXTRA_UDP_PORT, udpPort)
            putExtra(RemoteSessionActivity.EXTRA_PIN, pin)
            putExtra(RemoteSessionActivity.EXTRA_PAIR_CODE, pairCode)
            putExtra(RemoteSessionActivity.EXTRA_HOST_ID, hostId)
            putExtra(RemoteSessionActivity.EXTRA_DEVICE_ID, deviceId)
            putExtra(RemoteSessionActivity.EXTRA_DEVICE_TOKEN, deviceToken)
            putExtra(RemoteSessionActivity.EXTRA_MAC, mac)
            putExtra(RemoteSessionActivity.EXTRA_CERT_SHA256, certSha256)
            putExtra(RemoteSessionActivity.EXTRA_NAME, deviceName)
            putExtra(RemoteSessionActivity.EXTRA_PREFER_UDP, preferUdp)
        }
        startActivity(intent)
    }

    private fun refreshLanOnlineStatus(showToast: Boolean) {
        val savedList = store.list()
        if (savedList.isEmpty() || scanningLan) return
        scanningLan = true
        btnRefreshLan.text = "搜索中..."

        bgExecutor.execute {
            val discovered = try {
                LanMdnsDiscovery.scanLanHosts(this, timeoutMs = 1500L)
            } catch (_: Exception) {
                emptyList()
            }
            val onlineIds = HashSet<String>()
            var updatedIpCount = 0
            for (saved in store.list()) {
                val matched = LanMdnsDiscovery.selectBestMatchStrictly(
                    savedHostId = saved.hostId,
                    savedCertSha256 = saved.certSha256,
                    candidates = discovered,
                )
                if (matched != null) {
                    onlineIds.add(saved.id)
                    if (matched.ip != saved.host || matched.httpsPort != saved.httpsPort) {
                        store.updateHostEndpointStrictly(
                            hostId = saved.hostId,
                            certSha256 = saved.certSha256,
                            newIp = matched.ip,
                            newHttpsPort = matched.httpsPort,
                            newUdpPort = matched.udpPort,
                            newHostName = matched.hostName,
                            newMac = matched.mac,
                        )
                        updatedIpCount++
                    }
                }
            }
            runOnUiThread {
                scanningLan = false
                btnRefreshLan.text = "刷新在线状态"
                onlineSavedIds.clear()
                onlineSavedIds.addAll(onlineIds)
                renderSavedDevices()
                if (showToast) {
                    val tip = if (updatedIpCount > 0) {
                        "发现 ${onlineIds.size} 台在线电脑（已自动刷新 $updatedIpCount 台新 IP）"
                    } else {
                        "局域网扫描完成：${onlineIds.size} 台已保存电脑在线"
                    }
                    Toast.makeText(this, tip, Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun promptPairCodeForRevokedOrUnpairedHost(dev: SavedHostDevice) {
        val padPx = (18 * resources.displayMetrics.density).toInt()
        val et = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
            hint = "输入电脑端 6 位一次性配对码"
        }
        val container = FrameLayout(this).apply {
            setPadding(padPx, padPx / 2, padPx, 0)
            addView(et)
        }
        AlertDialog.Builder(this)
            .setTitle("需要重新配对「${dev.name}」")
            .setMessage("本机尚未获取或已被取消免密授权。请扫描电脑二维码，或直接输入电脑屏幕显示的 6 位一次性配对码：")
            .setView(container)
            .setPositiveButton("配对并连接") { _, _ ->
                val code = et.text?.toString()?.trim().orEmpty()
                if (code.length < 4) {
                    Toast.makeText(this, "请输入至少 4 位配对码", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                val deviceId = dev.deviceId.ifBlank { store.getOrCreateClientDeviceId() }
                launchSession(
                    host = dev.host,
                    httpsPort = dev.httpsPort,
                    udpPort = dev.udpPort,
                    pin = code,
                    pairCode = code,
                    hostId = dev.hostId,
                    deviceId = deviceId,
                    deviceToken = "",
                    mac = dev.mac,
                    certSha256 = dev.certSha256,
                    deviceName = dev.name,
                    preferUdp = dev.preferUdp,
                )
            }
            .setNeutralButton("去扫码") { _, _ ->
                val opts = ScanOptions()
                    .setPrompt("对准电脑端 CampusStream 二维码")
                    .setBeepEnabled(false)
                    .setOrientationLocked(false)
                qrLauncher.launch(opts)
            }
            .setNegativeButton("取消", null)
            .show()
            .window?.setBackgroundDrawableResource(R.drawable.bg_card_dark)
    }

    private fun sendWolToDevice(dev: SavedHostDevice) {
        if (dev.mac.isBlank()) return
        bgExecutor.execute {
            try {
                val res = UdpWakeSender.sendMagicPacket(dev.mac, dev.host)
                runOnUiThread {
                    Toast.makeText(
                        this,
                        "已发送网络唤醒包至 ${dev.name} (${res.normalizedMac})",
                        Toast.LENGTH_LONG,
                    ).show()
                }
            } catch (e: Exception) {
                runOnUiThread {
                    Toast.makeText(this, "唤醒失败: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun renderSavedDevices() {
        val list = store.list()
        devicesContainer.removeAllViews()
        txtEmptyDevices.visibility = if (list.isEmpty()) View.VISIBLE else View.GONE
        val inflater = LayoutInflater.from(this)

        for (dev: SavedHostDevice in list) {
            val row = inflater.inflate(R.layout.item_device, devicesContainer, false)
            val txtDot = row.findViewById<TextView>(R.id.txt_dev_online_dot)
            val txtName = row.findViewById<TextView>(R.id.txt_dev_name)
            val txtBadge = row.findViewById<TextView>(R.id.txt_dev_trust_badge)
            val txtSub = row.findViewById<TextView>(R.id.txt_dev_sub)
            val btnConnect = row.findViewById<MaterialButton>(R.id.btn_dev_connect)
            val btnDelete = row.findViewById<Button>(R.id.btn_dev_delete)
            val rowWol = row.findViewById<View>(R.id.row_dev_wol)
            val txtMacHint = row.findViewById<TextView>(R.id.txt_dev_mac_hint)
            val btnWake = row.findViewById<MaterialButton>(R.id.btn_dev_wake)

            val isOnline = dev.id in onlineSavedIds
            txtDot.text = if (isOnline) "●" else "○"
            txtDot.setTextColor(Color.parseColor(if (isOnline) "#34D399" else "#64748B"))

            txtName.text = dev.name
            if (dev.isTrusted) {
                txtBadge.text = "免密可直连"
                txtBadge.setBackgroundResource(R.drawable.bg_chip_active)
                txtBadge.setTextColor(Color.parseColor("#38BDF8"))
                btnConnect.text = "免密直连"
            } else {
                txtBadge.text = if (dev.pin.isNotBlank()) "PIN 连接" else "需重新配对"
                txtBadge.setBackgroundResource(R.drawable.bg_chip_locked)
                txtBadge.setTextColor(Color.parseColor("#FDE68A"))
                btnConnect.text = if (dev.pin.isNotBlank()) "连接" else "去配对"
            }

            val modeLabel = if (dev.preferUdp) "校园网直连" else "兼容通道"
            val onlineLabel = if (isOnline) " · 在线" else ""
            txtSub.text = "${dev.host}:${dev.httpsPort} · $modeLabel$onlineLabel"

            val showWol = !isOnline && dev.mac.isNotBlank()
            rowWol.visibility = if (showWol) View.VISIBLE else View.GONE
            if (showWol) {
                txtMacHint.text = "离线唤醒 MAC: ${dev.mac}"
                btnWake.setOnClickListener { sendWolToDevice(dev) }
            }

            btnConnect.setOnClickListener {
                if (dev.isTrusted) {
                    launchSession(
                        host = dev.host,
                        httpsPort = dev.httpsPort,
                        udpPort = dev.udpPort,
                        pin = "",
                        pairCode = "",
                        hostId = dev.hostId,
                        deviceId = dev.deviceId,
                        deviceToken = dev.deviceToken,
                        mac = dev.mac,
                        certSha256 = dev.certSha256,
                        deviceName = dev.name,
                        preferUdp = dev.preferUdp,
                    )
                } else if (dev.pin.isNotBlank()) {
                    val deviceId = dev.deviceId.ifBlank { store.getOrCreateClientDeviceId() }
                    launchSession(
                        host = dev.host,
                        httpsPort = dev.httpsPort,
                        udpPort = dev.udpPort,
                        pin = dev.pin,
                        pairCode = "",
                        hostId = dev.hostId,
                        deviceId = deviceId,
                        deviceToken = "",
                        mac = dev.mac,
                        certSha256 = dev.certSha256,
                        deviceName = dev.name,
                        preferUdp = dev.preferUdp,
                    )
                } else {
                    promptPairCodeForRevokedOrUnpairedHost(dev)
                }
            }
            btnDelete.setOnClickListener {
                store.delete(dev.id)
                renderSavedDevices()
            }
            devicesContainer.addView(row)
        }
    }
}
