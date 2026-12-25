package com.newsyatra.admin

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.util.UUID

class MainActivity : AppCompatActivity() {

    private val client = OkHttpClient()
    private val jsonType = "application/json; charset=utf-8".toMediaType()
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null

    private lateinit var webView: WebView
    private lateinit var uploadsScroll: ScrollView
    private lateinit var uploadsListLayout: LinearLayout
    private lateinit var lockScroll: ScrollView
    private lateinit var lockStatusText: TextView

    private val fileChooserLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        val uris = if (res.resultCode == Activity.RESULT_OK && res.data?.data != null) {
            arrayOf(res.data!!.data!!)
        } else null
        fileUploadCallback?.onReceiveValue(uris)
        fileUploadCallback = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ensureDeviceId()

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#061838"))
        }

        // Header + Settings button
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(24, 20, 24, 16)
            setBackgroundColor(Color.parseColor("#0B224D"))
        }
        val title = TextView(this).apply {
            text = "NEWS YATRA ADMIN"
            setTextColor(Color.parseColor("#FACC15"))
            textSize = 18f
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val settingsBtn = Button(this).apply {
            text = "Settings"
            setOnClickListener { showSettingsDialog() }
        }
        header.addView(title)
        header.addView(settingsBtn)
        root.addView(header)

        // Tabs
        val tabs = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(16, 8, 16, 8)
        }
        val btnTabReview = Button(this).apply {
            text = "Review"
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener { showTab(0) }
        }
        val btnTabUploads = Button(this).apply {
            text = "Upload Videos"
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener { showTab(1) }
        }
        val btnTabLive = Button(this).apply {
            text = "Live Lock"
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener { showTab(2) }
        }
        tabs.addView(btnTabReview)
        tabs.addView(btnTabUploads)
        tabs.addView(btnTabLive)
        root.addView(tabs)

        // Tab 0: WebView
        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            webViewClient = WebViewClient()
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    vw: WebView?,
                    cb: ValueCallback<Array<Uri>>?,
                    params: FileChooserParams?
                ): Boolean {
                    fileUploadCallback = cb
                    val intent = params?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply { type = "image/*" }
                    fileChooserLauncher.launch(intent)
                    return true
                }
            }
        }
        root.addView(webView)

        // Tab 1: Upload Videos
        uploadsListLayout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 16, 24, 24)
        }
        uploadsScroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
            visibility = View.GONE
            addView(uploadsListLayout)
        }
        root.addView(uploadsScroll)

        // Tab 2: Live Broadcaster Lock
        val lockLayout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 24, 24, 24)
        }
        lockStatusText = TextView(this).apply {
            text = "Checking live broadcaster status..."
            setTextColor(Color.WHITE)
            textSize = 15f
            setPadding(0, 0, 0, 24)
        }
        val btnAcquire = Button(this).apply {
            text = "Start as 24x7 Broadcaster"
            setOnClickListener { requestLiveLock(force = false) }
        }
        val btnForce = Button(this).apply {
            text = "Force Takeover"
            setOnClickListener { requestLiveLock(force = true) }
        }
        val btnRelease = Button(this).apply {
            text = "Release Broadcaster Lock"
            setOnClickListener { releaseLiveLock() }
        }
        lockLayout.addView(lockStatusText)
        lockLayout.addView(btnAcquire)
        lockLayout.addView(btnForce)
        lockLayout.addView(btnRelease)
        lockScroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
            visibility = View.GONE
            addView(lockLayout)
        }
        root.addView(lockScroll)

        setContentView(root)
        loadReviewWebView()
    }

    private fun prefs() = getSharedPreferences("ny_prefs", Context.MODE_PRIVATE)

    private fun ensureDeviceId(): String {
        val existing = prefs().getString("device_id", null)
        if (!existing.isNullOrEmpty()) return existing
        val id = Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID) ?: UUID.randomUUID().toString()
        prefs().edit().putString("device_id", id).apply()
        return id
    }

    private fun getBaseUrl(): String =
        (prefs().getString("server_url", "https://edge-producing-changing-development.trycloudflare.com") ?: "").trimEnd('/')

    private fun getPin(): String = prefs().getString("review_pin", "2468") ?: "2468"

    private fun showTab(idx: Int) {
        webView.visibility = if (idx == 0) View.VISIBLE else View.GONE
        uploadsScroll.visibility = if (idx == 1) View.VISIBLE else View.GONE
        lockScroll.visibility = if (idx == 2) View.VISIBLE else View.GONE
        if (idx == 0) loadReviewWebView()
        if (idx == 1) fetchUploads()
        if (idx == 2) refreshLockStatus()
    }

    private fun loadReviewWebView() {
        val base = getBaseUrl()
        if (base.isNotEmpty()) {
            webView.loadUrl("$base/review.html?pin=${Uri.encode(getPin())}")
        }
    }

    private fun showSettingsDialog() {
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(40, 20, 40, 10)
        }
        val urlInput = EditText(this).apply {
            hint = "Tunnel URL (https://...trycloudflare.com)"
            setText(getBaseUrl())
        }
        val pinInput = EditText(this).apply {
            hint = "REVIEW_PIN"
            setText(getPin())
        }
        layout.addView(urlInput)
        layout.addView(pinInput)

        AlertDialog.Builder(this)
            .setTitle("Server Settings")
            .setView(layout)
            .setPositiveButton("Save") { _, _ ->
                prefs().edit()
                    .putString("server_url", urlInput.text.toString().trim().trimEnd('/'))
                    .putString("review_pin", pinInput.text.toString().trim())
                    .apply()
                loadReviewWebView()
                Toast.makeText(this, "Settings saved", Toast.LENGTH_SHORT).show()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun fetchUploads() {
        uploadsListLayout.removeAllViews()
        val loading = TextView(this).apply { text = "Loading uploads..."; setTextColor(Color.WHITE) }
        uploadsListLayout.addView(loading)
        Thread {
            try {
                val req = Request.Builder()
                    .url("${getBaseUrl()}/api/uploads")
                    .addHeader("x-review-pin", getPin())
                    .build()
                client.newCall(req).execute().use { resp ->
                    val json = JSONObject(resp.body?.string() ?: "{}")
                    val arr = json.optJSONArray("uploads")
                    runOnUiThread {
                        uploadsListLayout.removeAllViews()
                        if (arr == null || arr.length() == 0) {
                            uploadsListLayout.addView(TextView(this).apply {
                                text = "No *_upload.mp4 files ready."
                                setTextColor(Color.LTGRAY)
                            })
                            return@runOnUiThread
                        }
                        for (i in 0 until arr.length()) {
                            val item = arr.getJSONObject(i)
                            val name = item.getString("name")
                            val sizeMb = item.getDouble("sizeMB")
                            val mod = item.getString("modifiedIst")
                            val dlPath = item.getString("downloadUrl")

                            val card = LinearLayout(this).apply {
                                orientation = LinearLayout.VERTICAL
                                setPadding(20, 20, 20, 20)
                                setBackgroundColor(Color.parseColor("#0B224D"))
                            }
                            card.addView(TextView(this).apply {
                                text = "$name ($sizeMb MB)\n$mod"
                                setTextColor(Color.WHITE)
                            })
                            val btnRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
                            val btnShare = Button(this).apply {
                                text = "Download & Share"
                                setOnClickListener { downloadAndShare(name, dlPath) }
                            }
                            val btnDel = Button(this).apply {
                                text = "Uploaded / Delete"
                                setOnClickListener { deleteUpload(name) }
                            }
                            btnRow.addView(btnShare)
                            btnRow.addView(btnDel)
                            card.addView(btnRow)
                            uploadsListLayout.addView(card)
                        }
                    }
                }
            } catch (e: Exception) {
                runOnUiThread { loading.text = "Error: ${e.message}" }
            }
        }.start()
    }

    private fun downloadAndShare(fileName: String, dlPath: String) {
        Toast.makeText(this, "Downloading $fileName...", Toast.LENGTH_SHORT).show()
        Thread {
            try {
                val req = Request.Builder()
                    .url("${getBaseUrl()}$dlPath")
                    .addHeader("x-review-pin", getPin())
                    .build()
                client.newCall(req).execute().use { resp ->
                    val dir = File(cacheDir, "uploads").apply { mkdirs() }
                    val outFile = File(dir, fileName)
                    resp.body?.byteStream()?.use { input ->
                        outFile.outputStream().use { output -> input.copyTo(output) }
                    }
                    val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", outFile)
                    runOnUiThread {
                        val shareIntent = Intent(Intent.ACTION_SEND).apply {
                            type = "video/mp4"
                            putExtra(Intent.EXTRA_STREAM, uri)
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        }
                        startActivity(Intent.createChooser(shareIntent, "Share $fileName"))
                    }
                }
            } catch (e: Exception) {
                runOnUiThread { Toast.makeText(this, "Download failed: ${e.message}", Toast.LENGTH_LONG).show() }
            }
        }.start()
    }

    private fun deleteUpload(fileName: String) {
        Thread {
            try {
                val body = JSONObject().put("uploadFile", fileName).toString().toRequestBody(jsonType)
                val req = Request.Builder()
                    .url("${getBaseUrl()}/api/mark-uploaded")
                    .addHeader("x-review-pin", getPin())
                    .post(body)
                    .build()
                client.newCall(req).execute().close()
                runOnUiThread { fetchUploads() }
            } catch (_: Exception) {}
        }.start()
    }

    private fun refreshLockStatus() {
        Thread {
            try {
                val req = Request.Builder()
                    .url("${getBaseUrl()}/api/status")
                    .addHeader("x-review-pin", getPin())
                    .build()
                client.newCall(req).execute().use { resp ->
                    val data = JSONObject(resp.body?.string() ?: "{}")
                    val lock = data.optJSONObject("liveLock")
                    val msg = if (lock == null) {
                        "Mode: Monitor (No active broadcaster)"
                    } else {
                        val dev = lock.optString("deviceName")
                        val hb = lock.optString("lastHeartbeatIst")
                        "Active Broadcaster: $dev\nLast Heartbeat: $hb"
                    }
                    runOnUiThread { lockStatusText.text = msg }
                }
            } catch (e: Exception) {
                runOnUiThread { lockStatusText.text = "Status error: ${e.message}" }
            }
        }.start()
    }

    private fun requestLiveLock(force: Boolean) {
        val deviceId = ensureDeviceId()
        val deviceName = "${Build.MANUFACTURER} ${Build.MODEL}"
        Thread {
            try {
                val body = JSONObject()
                    .put("deviceId", deviceId)
                    .put("deviceName", deviceName)
                    .put("force", force)
                    .toString()
                    .toRequestBody(jsonType)
                val req = Request.Builder()
                    .url("${getBaseUrl()}/api/live-lock")
                    .addHeader("x-review-pin", getPin())
                    .post(body)
                    .build()
                client.newCall(req).execute().use { resp ->
                    val ok = resp.isSuccessful
                    runOnUiThread {
                        if (ok) {
                            val svc = Intent(this, BroadcasterKeepAliveService::class.java)
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(svc) else startService(svc)
                            Toast.makeText(this, "This phone is now 24x7 Broadcaster", Toast.LENGTH_SHORT).show()
                        } else {
                            Toast.makeText(this, "Another device is live (staying in Monitor Mode)", Toast.LENGTH_LONG).show()
                        }
                        refreshLockStatus()
                    }
                }
            } catch (e: Exception) {
                runOnUiThread { Toast.makeText(this, "Lock error: ${e.message}", Toast.LENGTH_LONG).show() }
            }
        }.start()
    }

    private fun releaseLiveLock() {
        val deviceId = ensureDeviceId()
        Thread {
            try {
                val body = JSONObject().put("deviceId", deviceId).toString().toRequestBody(jsonType)
                val req = Request.Builder()
                    .url("${getBaseUrl()}/api/live-release")
                    .addHeader("x-review-pin", getPin())
                    .post(body)
                    .build()
                client.newCall(req).execute().close()
                runOnUiThread {
                    stopService(Intent(this, BroadcasterKeepAliveService::class.java))
                    refreshLockStatus()
                }
            } catch (_: Exception) {}
        }.start()
    }
}
