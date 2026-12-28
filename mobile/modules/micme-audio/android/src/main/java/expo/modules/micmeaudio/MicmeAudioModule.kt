package expo.modules.micmeaudio

import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class MicmeAudioModule : Module() {
  private var streamer: PcmStreamer? = null
  private val handler = Handler(Looper.getMainLooper())

  override fun definition() = ModuleDefinition {
    Name("MicmeAudio")
    Events("onState", "onLevel")

    Function("start") { url: String, voiceProcessing: Boolean ->
      streamer?.stop()
      streamer = PcmStreamer(
        url = url,
        initialVoiceProcessing = voiceProcessing,
        onState = { state, message -> sendEvent("onState", mapOf("state" to state, "message" to message)) },
        onLevel = { level -> sendEvent("onLevel", mapOf("level" to level)) },
      ).also { it.start() }
    }

    Function("stop") {
      streamer?.stop()
      streamer = null
    }

    Function("setMuted") { muted: Boolean ->
      streamer?.muted = muted
    }

    Function("setVoiceProcessing") { on: Boolean ->
      streamer?.setVoiceProcessing(on)
    }

    // Keeps streaming with the screen off or another app in front.
    Function("setForeground") { on: Boolean ->
      appContext.reactContext?.let { if (on) StreamService.start(it) else StreamService.stop(it) }
      Unit
    }

    // JS timers are paused in the background; promises are not.
    AsyncFunction("sleep") { ms: Double, promise: Promise ->
      handler.postDelayed({ promise.resolve(null) }, ms.toLong())
      Unit
    }

    OnDestroy {
      appContext.reactContext?.let { StreamService.stop(it) }
      streamer?.stop()
      streamer = null
    }
  }
}
