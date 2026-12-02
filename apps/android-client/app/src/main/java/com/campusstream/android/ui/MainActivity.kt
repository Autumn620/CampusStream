package com.campusstream.android.ui

import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import com.campusstream.android.R
import com.campusstream.android.protocol.PairingUriParser
import com.campusstream.android.storage.DeviceStore
import com.campusstream.android.storage.SavedHostDevice
import com.google.android.material.button.MaterialButton
import com.google.android.material.materialswitch.MaterialSwitch
import com.google.android.material.textfield.TextInputEditText
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

class MainActivity : AppCompatActivity() {

    private lateinit var store: DeviceStore
    private lateinit var inputHost: TextInputEditText
    private lateinit var inputPort: TextInputEditText
    private lateinit var inputPin: TextInputEditText
    private lateinit var inputName: TextInputEditText
    private lateinit var switchPreferUdp: MaterialSwitch
    private lateinit var devicesContainer: LinearLayout
    private lateinit var txtEmptyDevices: TextView

    private var pendingCertSha256: String = ""
    private var pendingUdpPort: Int = 48444

    private val qrLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result.contents
        if (raw.isNullOrBlank()) return@registerForActivityResult
        applyAndLaunchFromUri(raw, autoLaunch = true)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        store = DeviceStore(this)
        inputHost = findViewById(R.id.input_host)
        inputPort = findViewById(R.id.input_port)
        inputPin = findViewById(R.id.input_pin)
        inputName = findViewById(R.id.input_name)
        switchPreferUdp = findViewById(R.id.switch_prefer_udp)
        devicesContainer = findViewById(R.id.devices_container)
        txtEmptyDevices = findViewById(R.id.txt_empty_devices)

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
            val pin = inputPin.text?.toString()?.trim().orEmpty()
            val name = inputName.text?.toString()?.trim().orEmpty()

            if (host.isEmpty() || pin.length < 4) {
                Toast.makeText(this, "请输入 Windows IP 和至少 4 位 PIN 码", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            if (PairingUriParser.isDisallowedCampusIp(host)) {
                Toast.makeText(this, "已拦截虚拟/TUN 地址 ($host)，请填写校园网物理 IP", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            launchSession(
                host = host,
                httpsPort = port,
                udpPort = pendingUdpPort,
                pin = pin,
                certSha256 = pendingCertSha256,
                deviceName = name.ifEmpty { host },
                preferUdp = switchPreferUdp.isChecked,
            )
        }
    }

    override fun onResume() {
        super.onResume()
        renderSavedDevices()
    }

    private fun applyAndLaunchFromUri(raw: String, autoLaunch: Boolean) {
        try {
            val bundle = PairingUriParser.parse(raw)
            val ep = bundle.endpoints.first()
            inputHost.setText(ep.ip)
            inputPort.setText(ep.httpsPort.toString())
            inputPin.setText(bundle.pin)
            inputName.setText(bundle.hostName)
            pendingCertSha256 = bundle.certSha256
            pendingUdpPort = ep.udpPort

            if (autoLaunch) {
                launchSession(
                    host = ep.ip,
                    httpsPort = ep.httpsPort,
                    udpPort = ep.udpPort,
                    pin = bundle.pin,
                    certSha256 = bundle.certSha256,
                    deviceName = bundle.hostName,
                    preferUdp = switchPreferUdp.isChecked,
                )
            } else {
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
        certSha256: String,
        deviceName: String,
        preferUdp: Boolean,
    ) {
        val intent = Intent(this, RemoteSessionActivity::class.java).apply {
            putExtra(RemoteSessionActivity.EXTRA_HOST, host)
            putExtra(RemoteSessionActivity.EXTRA_HTTPS_PORT, httpsPort)
            putExtra(RemoteSessionActivity.EXTRA_UDP_PORT, udpPort)
            putExtra(RemoteSessionActivity.EXTRA_PIN, pin)
            putExtra(RemoteSessionActivity.EXTRA_CERT_SHA256, certSha256)
            putExtra(RemoteSessionActivity.EXTRA_NAME, deviceName)
            putExtra(RemoteSessionActivity.EXTRA_PREFER_UDP, preferUdp)
        }
        startActivity(intent)
    }

    private fun renderSavedDevices() {
        val list = store.list()
        devicesContainer.removeAllViews()
        txtEmptyDevices.visibility = if (list.isEmpty()) View.VISIBLE else View.GONE
        val inflater = LayoutInflater.from(this)

        for (dev: SavedHostDevice in list) {
            val row = inflater.inflate(R.layout.item_device, devicesContainer, false)
            row.findViewById<TextView>(R.id.txt_dev_name).text = dev.name
            val modeLabel = if (dev.preferUdp) "UDP极速" else "WSS稳定"
            row.findViewById<TextView>(R.id.txt_dev_sub).text =
                "${dev.host}:${dev.httpsPort} · $modeLabel"

            row.findViewById<MaterialButton>(R.id.btn_dev_connect).setOnClickListener {
                launchSession(
                    host = dev.host,
                    httpsPort = dev.httpsPort,
                    udpPort = dev.udpPort,
                    pin = dev.pin,
                    certSha256 = dev.certSha256,
                    deviceName = dev.name,
                    preferUdp = dev.preferUdp,
                )
            }
            row.findViewById<Button>(R.id.btn_dev_delete).setOnClickListener {
                store.delete(dev.id)
                renderSavedDevices()
            }
            devicesContainer.addView(row)
        }
    }
}
