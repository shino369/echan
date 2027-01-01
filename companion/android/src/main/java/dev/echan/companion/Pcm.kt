package dev.echan.companion

/** Single owner. All cursors are absolute mono samples, never bytes or wall time. */
internal class PcmQueue(private val capacity: Int, private val history: Int = 2048) {
    init { require(history in 1 until capacity) }
    private val bytes = ByteArray(capacity * 2)
    private var tail = 0L
    private var written = 0L
    var head = 0L
        private set
    val drained get() = head == tail

    fun offer(pcm: ByteArray): Boolean {
        if (pcm.size % 2 != 0 || tail + pcm.size / 2 - head > capacity - history) return false
        val at = (tail % capacity).toInt() * 2
        val first = minOf(pcm.size, bytes.size - at)
        pcm.copyInto(bytes, at, 0, first)
        pcm.copyInto(bytes, 0, first)
        tail += pcm.size / 2
        return true
    }

    fun writeTo(sink: (ByteArray, Int, Int) -> Int): Int {
        if (written == tail) return 0
        val at = (written % capacity).toInt() * 2
        val limit = minOf((tail - written).toInt() * 2, bytes.size - at)
        val n = sink(bytes, at, limit)
        if (n !in 0..limit || n % 2 != 0) return -1
        written += n / 2
        return n / 2
    }

    fun updateHead(samples: Long): Boolean {
        if (samples !in head..written) return false
        head = samples
        return true
    }

    fun window(): ByteArray {
        val out = ByteArray(history * 2)
        val count = minOf(head, history.toLong()).toInt() * 2
        val at = ((head - count / 2) % capacity).toInt() * 2
        val first = minOf(count, bytes.size - at)
        bytes.copyInto(out, out.size - count, at, at + first)
        bytes.copyInto(out, out.size - count + first, 0, count - first)
        return out
    }
}

/** Even speaker opt-in is for one actual device. A changed output needs another tap. */
internal class OutputGate {
    var armed = false
        private set
    var privateOnly = true
        private set
    private var device: Int? = null

    fun arm(headphones: Boolean) {
        privateOnly = headphones
        device = null
        armed = true
    }

    fun start(id: Int, privateRoute: Boolean): Boolean {
        if (device == null && armed && (!privateOnly || privateRoute)) device = id
        return safe(id, privateRoute)
    }

    fun safe(id: Int?, privateRoute: Boolean): Boolean {
        if (armed && id != null && device == id && (!privateOnly || privateRoute)) return true
        disarm()
        return false
    }

    fun disarm() {
        device = null
        armed = false
    }
}
