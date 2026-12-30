package io.soult.embara

import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContract
import androidx.core.app.ActivityOptionsCompat

/**
 * Stands in for the launcher a bridge gets from `register(activity)`: it counts the launches and shows
 * no dialog, so a request stays pending until the bridge itself answers it.
 */
class RecordingLauncher<I> : ActivityResultLauncher<I>() {
    var launches = 0
        private set

    override val contract: ActivityResultContract<I, *>
        get() = throw UnsupportedOperationException("the bridges never read the contract")

    override fun launch(input: I, options: ActivityOptionsCompat?) {
        launches++
    }

    override fun unregister() = Unit

    /** Puts this launcher into [bridge]'s private `launcher` field. */
    fun installIn(bridge: Any) {
        bridge.javaClass.getDeclaredField("launcher").apply { isAccessible = true }.set(bridge, this)
    }
}
