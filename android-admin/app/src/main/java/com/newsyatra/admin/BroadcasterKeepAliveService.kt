package com.newsyatra.admin

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

class BroadcasterKeepAliveService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private val handler = Handler(Looper.getMainLooper())
    private val client = OkHttpClient()
    private val jsonType = "application/json; charset=utf-8".toMediaType()

    private val heartbeatTask = object : Runnable {
        override fun run() {
            sendHeartbeat()
            handler.postDelayed(this, 30_000L)
        }
    }

    override fun onCreate() {
        super.onCreate()
        createChannel()
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "NewsYatraAdmin::BroadcasterWakeLock")
        wakeLock?.acquire(12 * 60 * 60 * 1000L)
        startForeground(101, buildNotification("News Yatra 24x7 Broadcaster Active"))
        handler.post(heartbeatTask)
    }

    override fun onDestroy() {
        handler.removeCallbacks(heartbeatTask)
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {}
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun sendHeartbeat() {
        val prefs = getSharedPreferences("ny_prefs", Context.MODE_PRIVATE)
        val baseUrl = prefs.getString("server_url", "")?.trimEnd('/') ?: return
        val pin = prefs.getString("review_pin", "2468") ?: "2468"
        val deviceId = prefs.getString("device_id", "") ?: return
        if (baseUrl.isEmpty() || deviceId.isEmpty()) return

        Thread {
            try {
                val body = JSONObject().put("deviceId", deviceId).toString().toRequestBody(jsonType)
                val req = Request.Builder()
                    .url("$baseUrl/api/live-heartbeat")
                    .addHeader("x-review-pin", pin)
                    .post(body)
                    .build()
                client.newCall(req).execute().use { resp ->
                    if (resp.code == 409) {
                        stopSelf()
                    }
                }
            } catch (_: Exception) {}
        }.start()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel("newsyatra_live", "News Yatra Live Lock", NotificationManager.IMPORTANCE_LOW)
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(text: String): Notification {
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, "newsyatra_live")
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setContentTitle("News Yatra Admin")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setOngoing(true)
            .build()
    }
}
