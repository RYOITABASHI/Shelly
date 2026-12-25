package expo.modules.terminalview

import android.content.Context
import android.graphics.Typeface

object FontManager {
    private val fontCache = mutableMapOf<String, Typeface>()

    fun getTypeface(context: Context, family: String, style: Int = Typeface.NORMAL): Typeface {
        val key = "$family-$style"
        return fontCache.getOrPut(key) {
            // JetBrains Mono is the only terminal font; any other name gets it too.
            val assetPath = when (style) {
                Typeface.BOLD -> "fonts/JetBrainsMono-Bold.ttf"
                Typeface.ITALIC -> "fonts/JetBrainsMono-Italic.ttf"
                else -> "fonts/JetBrainsMono-Regular.ttf"
            }
            try {
                Typeface.createFromAsset(context.assets, assetPath)
            } catch (e: Exception) {
                Typeface.MONOSPACE
            }
        }
    }

    fun clearCache() {
        fontCache.clear()
    }
}
