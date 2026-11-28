import assert from "node:assert/strict"
import test from "node:test"
import { canonical, modelOfBody, rewriteBody } from "../lib/request.mjs"

test("canonical：任意大小写转成文档写法", () => {
  assert.equal(canonical("xing4.1-preview"), "Xing4.1-Preview")
  assert.equal(canonical("XING4.1-PREVIEW"), "Xing4.1-Preview")
  assert.equal(canonical("telechat3-438b-a24b"), "TeleChat3-438B-A24B")
  assert.equal(canonical("unknown-model"), "unknown-model")
})

test("rewriteBody：max_tokens → max_completion_tokens", () => {
  const out = JSON.parse(rewriteBody("xing4.1-preview", JSON.stringify({
    model: "xing4.1-preview", messages: [], max_tokens: 100,
  })))
  assert.equal(out.max_completion_tokens, 100)
  assert.equal("max_tokens" in out, false)
})

test("rewriteBody：模型名统一成文档写法", () => {
  const out = JSON.parse(rewriteBody("xing4.0-29b-a4b", JSON.stringify({
    model: "teleai-maas/xing4.0-29b-a4b", messages: [],
  })))
  assert.equal(out.model, "Xing4.0-29B-A4B")
})

test("rewriteBody：reasoning_effort 删除；关闭类取值补 enable_thinking=false", () => {
  const off = JSON.parse(rewriteBody("xing4.1-preview", JSON.stringify({
    model: "xing4.1-preview", reasoning_effort: "none", messages: [],
  })))
  assert.equal("reasoning_effort" in off, false)
  assert.deepEqual(off.chat_template_kwargs, { enable_thinking: false })

  const high = JSON.parse(rewriteBody("xing4.1-preview", JSON.stringify({
    model: "xing4.1-preview", reasoning_effort: "high", messages: [],
  })))
  assert.equal("reasoning_effort" in high, false)
  assert.equal("chat_template_kwargs" in high, false)
})

test("rewriteBody：流式补 include_usage", () => {
  const out = JSON.parse(rewriteBody("xing4.1-preview", JSON.stringify({
    model: "xing4.1-preview", messages: [], stream: true,
  })))
  assert.deepEqual(out.stream_options, { include_usage: true })
})

test("rewriteBody：content 数组只留文本", () => {
  const out = JSON.parse(rewriteBody("xing4.1-preview", JSON.stringify({
    model: "xing4.1-preview",
    messages: [{ role: "user", content: [
      { type: "text", text: "hi" },
      { type: "image_url", image_url: { url: "data:image/png;base64,xxx" } },
    ] }],
  })))
  assert.equal(out.messages[0].content, "hi")
})

test("modelOfBody：拿不到 model 返回空串", () => {
  assert.equal(modelOfBody("not json"), "")
  assert.equal(modelOfBody(JSON.stringify({ messages: [] })), "")
  assert.equal(modelOfBody(JSON.stringify({ model: "xing4.1-preview" })), "xing4.1-preview")
})
