import { onDocumentCreated } from 'firebase-functions/v2/firestore'
import { onRequest } from 'firebase-functions/v2/https'
import { initializeApp } from 'firebase-admin/app'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
import { getMessaging } from 'firebase-admin/messaging'

initializeApp()

// { κλειδί: email } από το functions/.env
const KEYS = JSON.parse(process.env.QUICKADD_KEYS || '{}')

// Νέο μήνυμα στο chat -> push στις συσκευές του/της άλλου/ης
export const notifyChat = onDocumentCreated(
  { document: 'messages/{id}', region: 'europe-west1' },
  async (event) => {
    const msg = event.data?.data()
    if (!msg || !msg.by) return
    const db = getFirestore()

    const users = await db.collection('users').get()
    const sender = users.docs.find((d) => d.id === msg.by)?.data()
    const senderName = (sender?.name || sender?.email || 'MyFamilyApp').split(' ')[0]

    const targets = [] // { uid, token }
    users.docs.forEach((d) => {
      if (d.id === msg.by) return
      ;(d.data().tokens || []).forEach((token) => targets.push({ uid: d.id, token }))
    })
    console.log(`notifyChat: sender=${sender?.email}, users=${users.size}, targets=${targets.length}`)
    if (!targets.length) return

    const body = String(msg.text || '').slice(0, 140)
    let res
    try {
      res = await getMessaging().sendEach(
      targets.map(({ token }) => ({
        token,
        // data-only: το service worker της εφαρμογής εμφανίζει την ειδοποίηση
        data: { title: senderName, body, url: '/family-app/#chat' },
        webpush: { headers: { Urgency: 'high', TTL: '3600' } }
      }))
      )
    } catch (e) {
      console.error('sendEach threw', e?.code, e?.message)
      return
    }

    console.log(`notifyChat: sent success=${res.successCount} failure=${res.failureCount}`)
    // Καθάρισμα tokens που δεν ισχύουν πια
    const dead = []
    res.responses.forEach((r, i) => {
      const code = r.error?.code
      if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-argument') {
        dead.push(targets[i])
      } else if (r.error) {
        console.error('push failed', code, r.error.message)
      }
    })
    await Promise.all(
      dead.map(({ uid, token }) =>
        db.collection('users').doc(uid).update({ tokens: FieldValue.arrayRemove(token) })
      )
    )
  }
)

// Γρήγορη προσθήκη στα ψώνια από το iPhone (Συντομεύσεις/Siri), χωρίς να ανοίξει η εφαρμογή.
// Κάθε άτομο έχει δικό του μυστικό κλειδί (functions/.env, δεν ανεβαίνει στο GitHub).
export const quickAdd = onRequest(
  { region: 'europe-west1', cors: false, maxInstances: 2 },
  async (req, res) => {
    const src = req.method === 'POST' ? req.body || {} : req.query
    const email = Object.hasOwn(KEYS, String(src.key)) ? KEYS[String(src.key)] : null
    if (!email) {
      res.status(403).json({ ok: false, error: 'bad key' })
      return
    }
    const items = String(src.text || '')
      .split(/\r?\n/)
      .map((s) => s.trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, 20)
    if (!items.length) {
      res.status(400).json({ ok: false, error: 'no text' })
      return
    }
    const db = getFirestore()
    const user = (await db.collection('users').where('email', '==', email).limit(1).get()).docs[0]
    if (!user) {
      res.status(409).json({ ok: false, error: 'user has not logged in to the app yet' })
      return
    }
    const batch = db.batch()
    items.forEach((text) =>
      batch.set(db.collection('shopping').doc(), {
        text,
        done: false,
        by: user.id,
        createdAt: FieldValue.serverTimestamp()
      })
    )
    await batch.commit()
    res.json({ ok: true, added: items })
  }
)
