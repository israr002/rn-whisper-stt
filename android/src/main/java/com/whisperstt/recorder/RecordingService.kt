package com.whisperstt.recorder

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keeps the process allowed to use the microphone (and the CPU awake) while the app is in the
 * background or the screen is off. Android blocks mic capture for background apps otherwise.
 * The audio work itself stays in StreamingTranscriber; this service only holds the foreground state.
 */
class RecordingService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            ServiceCompat.startForeground(
                this, NOTIFICATION_ID,
                buildNotification(
                    intent?.getStringExtra(EXTRA_TITLE) ?: "Transcribing",
                    intent?.getStringExtra(EXTRA_TEXT) ?: "Listening and transcribing on device",
                ),
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
            )
        } catch (e: Exception) {
            // SecurityException / ForegroundServiceStartNotAllowedException (Android 12+): thrown here
            // on the main thread, it would crash the host app. Report it and give up the service;
            // transcription itself keeps running while the app stays in the foreground.
            Log.w(LOG_TAG, "startForeground failed", e)
            onStartFailed?.invoke(e.message ?: e.javaClass.simpleName)
            stopSelf()
            return START_NOT_STICKY
        }
        if (wakeLock == null) {
            wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "whisperstt:recording")
                .apply { acquire(MAX_RECORDING_MS) }
        }
        // Don't restart after the process is killed: the transcription session is gone with it
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        wakeLock?.takeIf { it.isHeld }?.release()
        wakeLock = null
        super.onDestroy()
    }

    private fun buildNotification(title: String, text: String): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Transcription", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val openApp = packageManager.getLaunchIntentForPackage(packageName)?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(openApp)
            .setOngoing(true)
            .setSilent(true)
            .build()
    }

    companion object {
        private const val LOG_TAG = "WhisperStt"
        private const val CHANNEL_ID = "whisperstt_recording"

        /** Called on the main thread if Android refuses the foreground service. */
        @Volatile
        var onStartFailed: ((String) -> Unit)? = null
        private const val NOTIFICATION_ID = 4501
        private const val MAX_RECORDING_MS = 4 * 60 * 60 * 1000L // safety cap on the wake lock
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_TEXT = "text"

        // Must be called while the app is in the foreground (e.g. from the record button)
        fun start(context: Context, title: String? = null, text: String? = null) =
            ContextCompat.startForegroundService(
                context,
                Intent(context, RecordingService::class.java)
                    .putExtra(EXTRA_TITLE, title)
                    .putExtra(EXTRA_TEXT, text)
            )

        fun stop(context: Context) {
            context.stopService(Intent(context, RecordingService::class.java))
        }
    }
}
