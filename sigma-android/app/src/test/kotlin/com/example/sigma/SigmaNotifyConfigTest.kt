package com.example.sigma

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SigmaNotifyConfigTest {

    @Test
    fun normalizeEndpoint_handlesIpPortAndFullUrl() {
        assertEquals("http://192.168.1.15:4242/api/notify", SigmaNotifyConfig.normalizeEndpoint("192.168.1.15"))
        assertEquals("http://192.168.1.15:4242/api/notify", SigmaNotifyConfig.normalizeEndpoint("192.168.1.15:4242"))
        assertEquals("http://192.168.1.15:4242/api/notify", SigmaNotifyConfig.normalizeEndpoint("http://192.168.1.15:4242/"))
        assertEquals("http://192.168.1.15:4242/api/notify", SigmaNotifyConfig.normalizeEndpoint("http://192.168.1.15:4242/api/notify"))
    }

    @Test
    fun dedup_blocksWithinFiveSecondsThenAllows() {
        val t0 = 1_000_000L
        assertFalse(SigmaNotifyConfig.isDuplicateAndRemember("WhatsApp", "Amma", "Hello", t0))
        assertTrue(SigmaNotifyConfig.isDuplicateAndRemember("WhatsApp", "Amma", "Hello", t0 + 2000L))
        assertFalse(SigmaNotifyConfig.isDuplicateAndRemember("WhatsApp", "Amma", "Hello", t0 + 5500L))
    }
}
