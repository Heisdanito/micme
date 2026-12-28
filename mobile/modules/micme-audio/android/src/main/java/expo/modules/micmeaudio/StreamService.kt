package expo.modules.micmeaudio

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log

/**
 * Keeps mic and camera streaming while MicMe is in the background or the
 * screen is off, and stops Wi-Fi power saving from causing audio gaps.
 */
class StreamService : Service() {
  companion object {
    private const val TAG = "MicmeStreamService"
    private const val CHANNEL = "micme-stream"
    private const val NOTIFICATION_ID = 8787

    /** Must be called while the app is visible; Android refuses it otherwise. */
    fun start(context: Context) {
      val intent = Intent(context, StreamService::class.java)
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent) else context.startService(intent)
      } catch (e: RuntimeException) {
        Log.w(TAG, "Not allowed to start now; streaming works while the app is open", e)
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, StreamService::class.java))
    }
  }

  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) startForeground(NOTIFICATION_ID, notification(), serviceTypes())
      else startForeground(NOTIFICATION_ID, notification())
      acquireLocks()
    } catch (e: RuntimeException) {
      Log.w(TAG, "Could not enter the foreground", e)
      stopSelf()
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    wakeLock?.takeIf { it.isHeld }?.release()
    wifiLock?.takeIf { it.isHeld }?.release()
    super.onDestroy()
  }

  /** Swiping the app away ends the session, so the mic never stays on unseen. */
  override fun onTaskRemoved(rootIntent: Intent?) {
    stopSelf()
    super.onTaskRemoved(rootIntent)
  }

  private fun granted(permission: String) = checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

  /** Android 14+ rejects a type whose permission hasn't been granted. */
  private fun serviceTypes(): Int {
    var types = 0
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      if (granted(Manifest.permission.RECORD_AUDIO)) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      if (granted(Manifest.permission.CAMERA)) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
    }
    return types
  }

  private fun notification(): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      getSystemService(NotificationManager::class.java)
        .createNotificationChannel(NotificationChannel(CHANNEL, "Streaming", NotificationManager.IMPORTANCE_LOW))
      Notification.Builder(this, CHANNEL)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    packageManager.getLaunchIntentForPackage(packageName)?.let {
      builder.setContentIntent(PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE))
    }
    return builder
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle("MicMe is streaming to your computer")
      .setContentText("Tap to open")
      .setOngoing(true)
      .build()
  }

  @Suppress("DEPRECATION")
  private fun acquireLocks() {
    if (wakeLock == null) {
      wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "micme:stream")
        .apply { setReferenceCounted(false); acquire() }
    }
    if (wifiLock == null) {
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
      wifiLock = (applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
        .createWifiLock(mode, "micme:stream")
        .apply { setReferenceCounted(false); acquire() }
    }
  }
}
