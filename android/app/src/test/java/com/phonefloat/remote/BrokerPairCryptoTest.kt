package com.phonefloat.remote

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import java.security.AlgorithmParameters
import java.security.interfaces.ECPrivateKey
import java.security.spec.ECParameterSpec
import java.security.spec.ECPrivateKeySpec
import java.math.BigInteger
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

class BrokerPairCryptoTest {

    companion object {
        private const val PHONE_PRIV_HEX = "1111111111111111111111111111111111111111111111111111111111111111"
        private const val EPH_PRIV_HEX = "2222222222222222222222222222222222222222222222222222222222222222"
        private const val CLIENT_PUB_B64 = "BAIX5hfwtkQ5KCePlpmeaaI6TywVK99tbN9m5bgCgtTtGUp968uXcS0t2jyoWqh2Wlb0X8dYWZZS8ol8ZTBuV5Q"
        private const val EPH_PUB_B64 = "BNZak5d8qj0bCBhS_1ennkZfFmBXcwS66tUF3TpIWJzzUBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoU"
        private const val PAIRING_ID = "pp_0123456789abcdef0123456789abcdef"
        private const val DEVICE_NONCE = "TEST_NONCE_0123456789abcdef_ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        private const val INFO_STR = "phonefloat-broker-token-envelope-v1"
        private const val SALT_HEX = "65c3dec6b2ba8ec616dff403ef5ab391750d540a1f82cc265c877e1123411b97"
        private const val IKM_HEX = "ccfc261f58193c98ca4ad4a53bbac6f0ee29bc4d48438090446908622ca79af6"
        private const val KEY_HEX = "39fdea8856bd8f403c2182a665d849d329b1239c4509925aac289af929100ea0"
        private const val IV_B64 = "AwMDAwMDAwMDAwMD"
        private const val TOKEN_PLAIN = "pfd_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        private const val CIPHERTEXT_B64 = "qvxYh-9rw1jCMOSgdyL7L8nco7bDoF6Za0wvCQXTTLkNfIo-OVzTfmeyH8N_H5YmP5Pd3A"
        private const val TAG_B64 = "Z7gNzK0S_r88XJNw3Ubt5Q"
        private const val CT_PLUS_TAG_B64 = "qvxYh-9rw1jCMOSgdyL7L8nco7bDoF6Za0wvCQXTTLkNfIo-OVzTfmeyH8N_H5YmP5Pd3Ge4DcytEv6_PFyTcN1G7eU"
    }

    private fun b64u(s: String): ByteArray = Base64.getUrlDecoder().decode(s)
    private fun hex(b: ByteArray): String = b.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    private fun hexBytes(h: String): ByteArray = h.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    private fun vectorEnvelope() = TokenEnvelopeDto(
        v = 1,
        alg = "ECDH-P256-HKDF-SHA256-A256GCM",
        ephPubKey = EPH_PUB_B64,
        iv = IV_B64,
        ciphertext = CIPHERTEXT_B64,
        tag = TAG_B64,
        expiresAt = 1_730_000_060_000L
    )

    private fun ecParams(): ECParameterSpec {
        val ap = AlgorithmParameters.getInstance("EC")
        ap.init(ECGenParameterSpec("secp256r1"))
        return ap.getParameterSpec(ECParameterSpec::class.java)
    }

    private fun privateKeyFromHex(h: String): PrivateKey {
        val params = ecParams()
        val d = BigInteger(1, hexBytes(h))
        return KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(d, params))
    }

    private fun refHmacSha256(key: ByteArray, msg: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(msg)
    }

    /** 独立参考 HKDF（与生产代码不共享实现），用于验证中间 key 字节与负例对照。 */
    private fun refHkdfKey(ikm: ByteArray, saltInput: ByteArray, info: ByteArray): ByteArray {
        val saltHash = MessageDigest.getInstance("SHA-256").digest(saltInput)
        val prk = refHmacSha256(saltHash, ikm)
        return refHmacSha256(prk, info + byteArrayOf(1))
    }

    private fun refEcdh(priv: PrivateKey, pubB64: String): ByteArray {
        val ka = KeyAgreement.getInstance("ECDH")
        ka.init(priv)
        ka.doPhase(BrokerPairCrypto.decodeUncompressedPublicKey(pubB64), true)
        val z = ka.generateSecret()
        return if (z.size >= 32) z.copyOfRange(z.size - 32, z.size) else ByteArray(32 - z.size) + z
    }

    @Test
    fun fixedVectorLengthsAndFullByteContentsMatchExactly() {
        val infoBytes = INFO_STR.toByteArray(Charsets.UTF_8)
        val pidBytes = PAIRING_ID.toByteArray(Charsets.UTF_8)
        val nonceBytes = DEVICE_NONCE.toByteArray(Charsets.UTF_8)

        assertEquals(35, infoBytes.size)
        assertEquals(35, PAIRING_ID.length)
        assertEquals(54, DEVICE_NONCE.length)
        assertEquals(54, nonceBytes.size)
        assertTrue(DEVICE_NONCE.matches(Regex("^[A-Za-z0-9_-]{16,128}$")))
        assertArrayEquals("phonefloat-broker-token-envelope-v1".toByteArray(Charsets.UTF_8), infoBytes)

        val saltInput = pidBytes + byteArrayOf(0x3A) + nonceBytes
        assertEquals(90, saltInput.size)
        val aad = pidBytes + byteArrayOf(0x7C.toByte()) + nonceBytes
        assertEquals(90, aad.size)
        // 单字节 0x7C 竖线，绝不包含 0x5C 反斜杠
        assertEquals(1, aad.count { it.toInt() == 0x7C })
        assertEquals(0, aad.count { it.toInt() == 0x5C })
        assertArrayEquals(
            ("pp_0123456789abcdef0123456789abcdef|TEST_NONCE_0123456789abcdef_ABCDEFGHIJKLMNOPQRSTUVWXYZ").toByteArray(Charsets.UTF_8),
            aad
        )

        assertEquals(SALT_HEX, hex(MessageDigest.getInstance("SHA-256").digest(saltInput)))

        val phonePriv = privateKeyFromHex(PHONE_PRIV_HEX)
        val ikm = refEcdh(phonePriv, EPH_PUB_B64)
        assertEquals(32, ikm.size)
        assertEquals(IKM_HEX, hex(ikm))

        val key = refHkdfKey(ikm, saltInput, infoBytes)
        assertEquals(32, key.size)
        assertEquals(KEY_HEX, hex(key))

        assertEquals(12, b64u(IV_B64).size)
        assertEquals(52, TOKEN_PLAIN.toByteArray(Charsets.UTF_8).size)
        assertEquals(52, b64u(CIPHERTEXT_B64).size)
        assertEquals(16, b64u(TAG_B64).size)
        assertEquals(68, b64u(CT_PLUS_TAG_B64).size)
        assertArrayEquals(b64u(CIPHERTEXT_B64) + b64u(TAG_B64), b64u(CT_PLUS_TAG_B64))
        assertEquals(65, b64u(CLIENT_PUB_B64).size)
        assertEquals(65, b64u(EPH_PUB_B64).size)
        assertEquals(0x04, b64u(CLIENT_PUB_B64)[0].toInt() and 0xFF)
        assertEquals(0x04, b64u(EPH_PUB_B64)[0].toInt() and 0xFF)
    }

    @Test
    fun forwardEncryptionWithFixedEphPrivAndIvProducesExactNodeCiphertextAndTag() {
        val sealed = BrokerPairCrypto.sealTokenEnvelopeDeterministic(
            tokenPlain = TOKEN_PLAIN,
            clientPubKeyB64url = CLIENT_PUB_B64,
            pairingId = PAIRING_ID,
            deviceNonce = DEVICE_NONCE,
            ephPrivKeyBytes = hexBytes(EPH_PRIV_HEX),
            ivBytes = b64u(IV_B64)
        )
        assertEquals(1, sealed.v)
        assertEquals("ECDH-P256-HKDF-SHA256-A256GCM", sealed.alg)
        assertEquals(EPH_PUB_B64, sealed.ephPubKey)
        assertEquals(IV_B64, sealed.iv)
        assertEquals(CIPHERTEXT_B64, sealed.ciphertext)
        assertEquals(TAG_B64, sealed.tag)
        assertEquals(b64u(CT_PLUS_TAG_B64).size, b64u(sealed.ciphertext).size + b64u(sealed.tag).size)
    }

    @Test
    fun reverseDecryptFixedVectorReturnsExactTokenPlain() {
        val token = BrokerPairCrypto.decryptTokenEnvelope(
            privateKeyFromHex(PHONE_PRIV_HEX), vectorEnvelope(), PAIRING_ID, DEVICE_NONCE
        )
        assertEquals(TOKEN_PLAIN, token)
        assertEquals(52, token.length)
        assertTrue(token.startsWith("pfd_"))
    }

    @Test
    fun extraNodeGeneratedVectorsWithNonStandardNonceLengthsDecrypt() {
        // 来自 Node F01 sealTokenEnvelope 真实输出（55 字符与 86 字符 nonce，均非 43/48，验证完整字节不截断）
        val cases = listOf(
            arrayOf(
                "a87132cc69391e46f22dce5f3fac026051426cfd63f62fa05e0b18ea5aae9591",
                "pp_48c4a12654d6509febf885b88002564f",
                "OJ4FMPURYw8Dpycck_bMBSL_j5vhvtM1eY4MEJFNRQQHFnoeQ988lik",
                "BGuInnf2A8U_2oKVFTxuDWzHwr6NyybJCxVKxa20sOwfEuA0PakE2duK8ajwEC9qcyNxM6EI5XsB50TXHyOdjlU",
                "wdclFEA3Vcwrjzbv",
                "Ai1fwENT_LOUgkPg1_Cw39v5jRUViZ4Bh5AVi94J0SW605pX39yzbMcG4SMUe2Au3WWAOQ",
                "VP8JstvippVqqOfw04QZug",
                "pfd_814fc4dcb9ea2ab997052ff6fe0c76994068368d503c6c5e"
            ),
            arrayOf(
                "fc156a93de84667c69654a8073a71f8552825bd5b7259728407a512b29d8de0e",
                "pp_854d7d8d52704f568ca474f9affbe2b5",
                "Ni4-Nh34PDUFeyQezva3vcSfYpNOsAHSZiXwmumKWOnfJ2LunEl5XobfltEQl7ZPv_1hjvvw1JBK-lKL3yNvSw",
                "BFITkocAK_2H3X5iPSQYhGyJuOrOWmxwAacXIqUSFzkTmUiog20j2sDNYgjMBCTj_Qq-7DTiFyXjcH2j8S9RR98",
                "zb_fhfxGP5EpLZ8O",
                "W9yiQOdYISYEFLTP1IwrQcTVMiRBWCvPqcaHj_KRAVV514AfgbFLnR-JQDIse3rZCeoQDQ",
                "jkwd_Qvufbc4wxcMaprsWQ",
                "pfd_47189363fdfe169042631113995f96b62f71150c43382944"
            )
        )
        assertTrue(cases[0][2].length != 43 && cases[0][2].length != 48)
        assertTrue(cases[1][2].length > 80)
        for (c in cases) {
            val env = TokenEnvelopeDto(1, BrokerPairCrypto.TOKEN_ENVELOPE_ALG, c[3], c[4], c[5], c[6], 0L)
            assertEquals(c[7], BrokerPairCrypto.decryptTokenEnvelope(privateKeyFromHex(c[0]), env, c[1], c[2]))
        }
    }

    @Test
    fun antiTruncationNegativeControls48And28MustFail() {
        val phonePriv = privateKeyFromHex(PHONE_PRIV_HEX)
        // 1) 把 deviceNonce 截成 48 字符 → 生产 4 参数 decrypt 必须抛异常（GCM tag 校验失败）
        val truncatedNonce48 = DEVICE_NONCE.take(48)
        assertEquals(48, truncatedNonce48.length)
        assertFailsWithException {
            BrokerPairCrypto.decryptTokenEnvelope(phonePriv, vectorEnvelope(), PAIRING_ID, truncatedNonce48)
        }

        // 独立参考计算：48 字符 nonce 派生 key 与正确 key 不同
        val ikm = refEcdh(phonePriv, EPH_PUB_B64)
        val infoBytes = INFO_STR.toByteArray(Charsets.UTF_8)
        val wrongSaltInput48 = PAIRING_ID.toByteArray(Charsets.UTF_8) + byteArrayOf(0x3A) + truncatedNonce48.toByteArray(Charsets.UTF_8)
        val wrongKey48 = refHkdfKey(ikm, wrongSaltInput48, infoBytes)
        assertNotEquals(KEY_HEX, hex(wrongKey48))
        assertFalse(tryAesGcmDecrypt(wrongKey48, ikm, phonePriv, PAIRING_ID, truncatedNonce48))

        // 2) 把 info 截成前 28 字节 → 派生 key 不同，用它解密向量密文必失败
        assertEquals(35, infoBytes.size)
        val info28 = infoBytes.copyOf(28)
        assertEquals(28, info28.size)
        val saltInput = PAIRING_ID.toByteArray(Charsets.UTF_8) + byteArrayOf(0x3A) + DEVICE_NONCE.toByteArray(Charsets.UTF_8)
        val wrongKey28 = refHkdfKey(ikm, saltInput, info28)
        assertNotEquals(KEY_HEX, hex(wrongKey28))

        // 用 info28 派生的错误 key 尝试直接 AES-GCM 解密向量 ct+tag 与 AAD 必失败
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(wrongKey28, "AES"), GCMParameterSpec(128, b64u(IV_B64)))
        cipher.updateAAD(PAIRING_ID.toByteArray(Charsets.UTF_8) + byteArrayOf(0x7C.toByte()) + DEVICE_NONCE.toByteArray(Charsets.UTF_8))
        assertFailsWithException { cipher.doFinal(b64u(CT_PLUS_TAG_B64)) }
    }

    private fun tryAesGcmDecrypt(wrongKey: ByteArray, ikm: ByteArray, phonePriv: PrivateKey, pid: String, nonce: String): Boolean {
        return try {
            val aad = pid.toByteArray(Charsets.UTF_8) + byteArrayOf(0x7C.toByte()) + nonce.toByteArray(Charsets.UTF_8)
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.DECRYPT_MODE, SecretKeySpec(wrongKey, "AES"), GCMParameterSpec(128, b64u(IV_B64)))
            c.updateAAD(aad)
            c.doFinal(b64u(CIPHERTEXT_B64) + b64u(TAG_B64))
            true
        } catch (e: Exception) {
            false
        }
    }

    @Test
    fun tamperedTagCiphertextWrongKeyWrongNonceWrongPidBadAlgVersionAndNonTokenPlainRejected() {
        val priv = privateKeyFromHex(PHONE_PRIV_HEX)

        // 篡改 tag
        val tagBytes = b64u(TAG_B64).also { it[0] = (it[0].toInt() xor 0x01).toByte() }
        val badTagEnv = vectorEnvelope().copy(tag = Base64.getUrlEncoder().withoutPadding().encodeToString(tagBytes))
        assertFailsWithException { BrokerPairCrypto.decryptTokenEnvelope(priv, badTagEnv, PAIRING_ID, DEVICE_NONCE) }

        // 篡改 ciphertext 1 字节
        val ctBytes = b64u(CIPHERTEXT_B64).also { it[5] = (it[5].toInt() xor 0x20).toByte() }
        val badCtEnv = vectorEnvelope().copy(ciphertext = Base64.getUrlEncoder().withoutPadding().encodeToString(ctBytes))
        assertFailsWithException { BrokerPairCrypto.decryptTokenEnvelope(priv, badCtEnv, PAIRING_ID, DEVICE_NONCE) }

        // 错私钥
        val otherPriv = BrokerPairCrypto.generateEphemeralKeyPair().private
        assertFailsWithException { BrokerPairCrypto.decryptTokenEnvelope(otherPriv, vectorEnvelope(), PAIRING_ID, DEVICE_NONCE) }

        // 错 nonce / 错 pairingId
        assertFailsWithException { BrokerPairCrypto.decryptTokenEnvelope(priv, vectorEnvelope(), PAIRING_ID, DEVICE_NONCE + "x") }
        assertFailsWithException { BrokerPairCrypto.decryptTokenEnvelope(priv, vectorEnvelope(), "pp_" + "f".repeat(32), DEVICE_NONCE) }

        // alg / v 不匹配
        assertFailsWithException { BrokerPairCrypto.decryptTokenEnvelope(priv, vectorEnvelope().copy(alg = "A256GCM"), PAIRING_ID, DEVICE_NONCE) }
        assertFailsWithException { BrokerPairCrypto.decryptTokenEnvelope(priv, vectorEnvelope().copy(v = 2), PAIRING_ID, DEVICE_NONCE) }

        // 非曲线上公钥（翻转最后一个坐标字节导致曲线方程不成立）
        val rawEph = b64u(EPH_PUB_B64)
        rawEph[64] = (rawEph[64].toInt() xor 0x01).toByte()
        val badPointEnv = vectorEnvelope().copy(ephPubKey = Base64.getUrlEncoder().withoutPadding().encodeToString(rawEph))
        assertFailsWithException { BrokerPairCrypto.decryptTokenEnvelope(priv, badPointEnv, PAIRING_ID, DEVICE_NONCE) }

        // 非 pfd_ 52 字符格式 token 加密后也必须拒绝
        val kp = BrokerPairCrypto.generateEphemeralKeyPair()
        val pubB64 = BrokerPairCrypto.encodeUncompressedPublicKey(kp.public)
        val shortTokenEnv = BrokerPairCrypto.sealTokenEnvelopeDeterministic(
            tokenPlain = "pfd_short", clientPubKeyB64url = pubB64, pairingId = PAIRING_ID,
            deviceNonce = DEVICE_NONCE, ephPrivKeyBytes = hexBytes(EPH_PRIV_HEX), ivBytes = b64u(IV_B64)
        ).copy(expiresAt = 0L)
        assertFailsWithException { BrokerPairCrypto.decryptTokenEnvelope(kp.private, shortTokenEnv, PAIRING_ID, DEVICE_NONCE) }
    }

    private fun assertFailsWithException(block: () -> Unit) {
        try {
            block()
            fail("预期抛出异常但正常返回了")
        } catch (e: AssertionError) {
            throw e
        } catch (e: Exception) {
            // 预期通过
        }
    }

    @Test
    fun nonceAndPublicKeyGeneratorsAndTwoHundredRandomRoundTrips() {
        val nonces = mutableSetOf<String>()
        repeat(200) {
            val nonce = BrokerPairCrypto.generateDeviceNonce()
            assertEquals(43, nonce.length)
            assertTrue(nonce.matches(Regex("^[A-Za-z0-9_-]{16,128}$")))
            assertTrue(nonces.add(nonce)) // 200 次随机生成无重复
        }

        repeat(200) { idx ->
            val phoneKp = BrokerPairCrypto.generateEphemeralKeyPair()
            val pubB64 = BrokerPairCrypto.encodeUncompressedPublicKey(phoneKp.public)
            assertEquals(87, pubB64.length)
            assertEquals(65, b64u(pubB64).size)
            assertEquals(0x04, b64u(pubB64)[0].toInt() and 0xFF)

            val pid = "pp_" + hex(ByteArray(16).also { java.security.SecureRandom().nextBytes(it) })
            val nonce = BrokerPairCrypto.generateDeviceNonce()
            val expectedToken = "pfd_" + hex(ByteArray(24).also { java.security.SecureRandom().nextBytes(it) })
            val ephPrivBytes = ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }
            val ivBytes = ByteArray(12).also { java.security.SecureRandom().nextBytes(it) }

            val env = BrokerPairCrypto.sealTokenEnvelopeDeterministic(expectedToken, pubB64, pid, nonce, ephPrivBytes, ivBytes)
            assertEquals(43, nonce.length)
            val decrypted = BrokerPairCrypto.decryptTokenEnvelope(phoneKp.private, env, pid, nonce)
            assertEquals(expectedToken, decrypted)
            assertTrue(idx < 200)
        }
    }

    @Test
    fun pureKotlinCryptoFileHasZeroAndroidOrOrgJsonImports() {
        val src = readMainSource("BrokerPairCrypto.kt")
        assertFalse(src.contains("import android."))
        assertFalse(src.contains("import org.json"))
        assertTrue(src.contains("fun decryptTokenEnvelope("))
    }

    private fun readMainSource(name: String): String {
        val candidates = listOf(
            java.io.File("src/main/java/com/phonefloat/remote/$name"),
            java.io.File("app/src/main/java/com/phonefloat/remote/$name"),
            java.io.File("android/app/src/main/java/com/phonefloat/remote/$name")
        )
        val f = candidates.firstOrNull { it.exists() } ?: throw IllegalStateException("找不到源文件 $name")
        return f.readText(Charsets.UTF_8)
    }
}
