package expo.modules.micmeaudio

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Process
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Captures the mic and streams raw PCM16 (48 kHz mono, 20 ms frames) to the
 * desktop over a WebSocket. Reconnects on its own and drops audio instead of
 * piling up latency when the link is slow.
 */
class PcmStreamer(
  private val url: String,
  initialVoiceProcessing: Boolean,
  private val onState: (String, String?) -> Unit,
  private val onLevel: (Double) -> Unit,
) {
  companion object {
    const val SAMPLE_RATE = 48000
    const val FRAME_SAMPLES = 960 // 20 ms
    const val MAX_QUEUE_BYTES = 48000L // ~0.5 s; beyond this, frames are dropped
  }

  @Volatile var muted = false
  @Volatile private var voiceProcessing = initialVoiceProcessing
  @Volatile private var running = false
  @Volatile private var restartRecorder = false
  @Volatile private var socket: WebSocket? = null
  @Volatile private var open = false
  private var thread: Thread? = null

  private val client = OkHttpClient.Builder()
    .connectTimeout(4, TimeUnit.SECONDS)
    .pingInterval(5, TimeUnit.SECONDS)
    .build()

  fun start() {
    running = true
    connect()
    thread = Thread({ captureLoop() }, "micme-audio").also { it.start() }
  }

  @Synchronized
  fun stop() {
    running = false
    open = false
    socket?.close(1000, "stop")
    socket = null
    thread?.interrupt()
    thread = null
    client.dispatcher.executorService.shutdown()
    client.connectionPool.evictAll()
    onState("stopped", null)
  }

  fun setVoiceProcessing(on: Boolean) {
    if (on != voiceProcessing) {
      voiceProcessing = on
      restartRecorder = true
    }
  }

  @Synchronized
  private fun connect() {
    if (!running) return
    onState("connecting", null)
    socket = client.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        if (webSocket !== socket) return
        open = true
        onState("streaming", null)
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {}

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        lost(webSocket, if (reason.isNotEmpty()) reason else "closed")
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        lost(webSocket, t.message ?: "connection failed")
      }
    })
  }

  private fun lost(ws: WebSocket, reason: String) {
    if (ws !== socket) return
    open = false
    if (!running) return
    onState("retrying", reason)
    Thread {
      try {
        Thread.sleep(1000)
      } catch (_: InterruptedException) {
        return@Thread
      }
      if (running && ws === socket) connect()
    }.start()
  }

  private class Recorder(val rec: AudioRecord, private val effects: List<AudioEffect>) {
    fun release() {
      effects.forEach { runCatching { it.release() } }
      runCatching { rec.stop() }
      rec.release()
    }
  }

  /** Returns null when the mic can't be opened right now (a call, another app). */
  @SuppressLint("MissingPermission")
  private fun openRecorder(): Recorder? {
    val minBytes = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val clean = voiceProcessing
    val source = if (clean) MediaRecorder.AudioSource.VOICE_COMMUNICATION else MediaRecorder.AudioSource.MIC
    val rec = try {
      AudioRecord(source, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, max(minBytes, FRAME_SAMPLES * 2 * 4))
    } catch (_: IllegalArgumentException) {
      return null
    }
    if (rec.state != AudioRecord.STATE_INITIALIZED) {
      rec.release()
      return null
    }
    val effects = mutableListOf<AudioEffect>()
    if (clean) {
      val id = rec.audioSessionId
      runCatching {
        if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(id)?.let { effects += it }
        if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(id)?.let { effects += it }
        if (AutomaticGainControl.isAvailable()) AutomaticGainControl.create(id)?.let { effects += it }
        effects.forEach { it.enabled = true }
      }
    }
    val recorder = Recorder(rec, effects)
    try {
      rec.startRecording()
    } catch (_: IllegalStateException) {
      recorder.release()
      return null
    }
    if (rec.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
      recorder.release()
      return null
    }
    return recorder
  }

  /** Reopens the mic with a growing pause for as long as the session runs. */
  private fun captureLoop() {
    Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
    var failures = 0
    try {
      while (running) {
        restartRecorder = false
        val recorder = openRecorder()
        if (recorder != null) {
          if (failures > 0) onState(if (open) "streaming" else "connecting", null)
          val frames = try {
            pump(recorder.rec)
          } finally {
            recorder.release()
          }
          if (frames > 0) failures = 0
          if (restartRecorder) continue
        }
        if (!running) return
        failures++
        if (failures == 3) onState("error", "The microphone is busy. MicMe will continue as soon as it's free.")
        Thread.sleep(min(3000L, 250L * failures))
      }
    } catch (_: InterruptedException) {
      // stop() was called
    } catch (e: Exception) {
      if (running) onState("error", e.message ?: "Audio capture failed")
    }
  }

  /** Streams until stopped, reconfigured, or the mic fails. Returns frames read. */
  private fun pump(rec: AudioRecord): Long {
    val frame = ShortArray(FRAME_SAMPLES)
    val bytes = ByteArray(FRAME_SAMPLES * 2)
    val silence = ByteArray(FRAME_SAMPLES * 2).toByteString()
    var lastLevel = 0L
    var frames = 0L
    while (running && !restartRecorder) {
      var read = 0
      while (read < FRAME_SAMPLES) {
        val n = rec.read(frame, read, FRAME_SAMPLES - read)
        if (n <= 0) return frames // the audio device went away; reopen it
        read += n
      }
      frames++

      var peak = 0
      for (i in 0 until FRAME_SAMPLES) {
        val s = frame[i].toInt()
        peak = max(peak, abs(s))
        bytes[i * 2] = (s and 0xff).toByte()
        bytes[i * 2 + 1] = ((s shr 8) and 0xff).toByte()
      }

      val ws = socket
      if (open && ws != null && ws.queueSize() < MAX_QUEUE_BYTES) {
        ws.send(if (muted) silence else bytes.toByteString(0, bytes.size))
      }

      val now = System.currentTimeMillis()
      if (now - lastLevel > 100) {
        lastLevel = now
        onLevel(if (muted) 0.0 else peak / 32768.0)
      }
    }
    return frames
  }
}
