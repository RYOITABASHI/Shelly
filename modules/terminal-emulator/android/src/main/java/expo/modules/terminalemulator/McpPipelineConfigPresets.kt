package expo.modules.terminalemulator

import org.json.JSONArray
import org.json.JSONObject

/** Snapshot presets for already validated configs. Mirrors lib/agent-pipeline-presets.ts. */
internal object McpPipelineConfigPresets {
    const val REVIEW_OUTPUT_CONTRACT =
        "Output contract: the first line of your answer is exactly \"VERDICT: PASS\" (nothing needs fixing) or \"VERDICT: REVISE\", followed by at most 10 numbered findings."

    fun pipeline(config: JSONObject): JSONObject {
        val instructions = config.getJSONObject("instructions")
        val engines = config.getJSONObject("engines")
        val english = config.getString("lang") == "en"
        val queued = config.optBoolean("queue")
        val refill = instructions.has("topics")
        val offset = (if (queued) 1 else 0) + (if (refill) 1 else 0)
        val rounds = config.optInt("reviewRounds", 2)
        val versions = indices((0..rounds).map { offset + 1 + 2 * it })
        val steps = JSONArray()
        if (refill) {
            steps.put(localStep(instructions.getString("topics"), json("kind" to "queue-refill")))
        }
        if (queued) {
            val pop = json("kind" to "queue-pop")
            val materials = config.optJSONObject("materials")
            val instruction = if (materials == null) {
                if (english) "Take the next topic from the queue (no model)" else "キューから次のテーマを取る（モデルは使わない）"
            } else {
                pop.put("materials", json(
                    "root" to materials.getString("root"),
                    "maxFiles" to materials.optInt("maxFiles", 5),
                    "maxBytes" to materials.optInt("maxBytes", 20000),
                    "lang" to config.getString("lang"),
                ))
                if (english) {
                    "Take the next topic from the queue and read the materials it names (no model)"
                } else {
                    "キューから次のテーマを取り、書かれた材料を読む（モデルは使わない）"
                }
            }
            steps.put(localStep(instruction, pop))
        }
        val research = engines.getJSONObject("research")
        val writer = engines.getJSONObject("write")
        val reviewer = engines.getJSONObject("review")
        steps.put(pinnedStep(instructions.getString("research"), research))
        steps.put(pinnedStep(instructions.getString("write"), writer))
        val review = instructions.getString("review") + "\n\n" + REVIEW_OUTPUT_CONTRACT
        for (round in 1..rounds) {
            val version = offset + 2 * round - 1
            steps.put(pinnedStep(review, reviewer).put("handoff", json(
                "kind" to "review", "of" to indices(listOf(offset, version)), "round" to round,
            )))
            steps.put(pinnedStep(instructions.getString("revise"), writer).put("handoff", json(
                "kind" to "revise", "of" to indices(listOf(version, version + 1)), "round" to round,
            )))
        }
        config.optJSONObject("voice")?.let { voice ->
            val instruction = if (english) {
                "Ghostwrite the author view from the voice profile (text-only CLI, then a review)"
            } else {
                "本人の見解をプロフィールから代筆する（テキストのみの CLI、査読つき）"
            }
            val local = json(
                "kind" to "voice",
                "of" to versions,
                "profile" to voice.getString("profile"),
                "profileSha256" to voice.getString("profileSha256"),
                "lang" to config.getString("lang"),
                "writer" to (voice.optJSONObject("engine") ?: json(
                    "type" to "cli", "cli" to "claude", "textOnly" to true,
                )),
                "review" to voice.getJSONObject("review"),
                "author" to voice.getString("author"),
            )
            if (voice.optBoolean("optional")) local.put("optional", true)
            steps.put(localStep(instruction, local))
        }

        val id = config.getString("id")
        val assemble = json(
            "kind" to "assemble",
            "parts" to JSONArray().put(versions),
            "stream" to id,
            "footer" to config.getString("footer"),
            "quality" to copy(config.optJSONObject("quality")).put("selfTalk", true),
        )
        for (key in listOf("lintTerms", "nameLint")) {
            config.opt(key)?.let { assemble.put(key, it) }
        }
        if (config.optBoolean("lintSources")) assemble.put("lintSources", true)
        val editor = config.optJSONObject("editor")
        val assembleInstruction = if (editor == null) {
            if (english) {
                "Assemble the draft with frontmatter and Sources (no model)"
            } else {
                "記事を組み立てて、フロントマターと Sources を付ける（モデルは使わない）"
            }
        } else {
            assemble.put("editor", json(
                "notes" to indices(listOf(offset)),
                "lang" to config.getString("lang"),
                "engine" to copy(editor, "rubric", "minScore"),
                "rubric" to editor.getString("rubric"),
                "minScore" to editor.optDouble("minScore", 3.5),
            ))
            if (english) {
                "Have the editor score the draft, then assemble it with frontmatter and Sources"
            } else {
                "編集者が下書きを採点し、フロントマターと Sources を付けて組み立てる"
            }
        }
        config.optJSONObject("fetchSources")?.let {
            assemble.put("fetchSources", json(
                "max" to it.optInt("max", 2),
                "maxCharsEach" to it.optInt("maxCharsEach", 8000),
            ))
        }
        steps.put(localStep(assembleInstruction, assemble))
        return preset(config, id, engines.optJSONObject("agent") ?: copy(research, "searchMode"), steps)
    }

    fun digest(config: JSONObject): JSONObject {
        val english = config.getString("lang") == "en"
        val steps = JSONArray()
            .put(localStep(
                if (english) "List today's drafts (no model)" else "きょうの下書きを一覧にする（モデルは使わない）",
                json("kind" to "list-drafts", "streams" to config.getJSONArray("streams")),
            ))
            .put(localStep(
                if (english) "Save the list as the digest (no model)" else "一覧をダイジェストとして保存する（モデルは使わない）",
                json(
                    "kind" to "assemble", "parts" to JSONArray().put(indices(listOf(0))),
                    "stream" to "digest", "footer" to config.getString("footer"), "plain" to true,
                ),
            ))
        return preset(config, "digest", config.getJSONObject("engine"), steps)
    }

    private fun preset(config: JSONObject, id: String, tool: JSONObject, steps: JSONArray): JSONObject {
        val folder = config.getString("outputFolder")
        val schedule = config.getString("schedule")
        return json(
            "name" to config.getString("name"),
            "prompt" to config.getString("prompt"),
            "orchestration" to json("steps" to steps, "longform" to true),
            "schedule" to schedule,
            "scheduleLabel" to config.optString("scheduleLabel", schedule),
            "autonomous" to false,
            "tool" to tool,
            "action" to json("type" to "draft"),
            "output" to json(
                "outputPath" to if (folder.endsWith('/')) folder else "${folder}/",
                "outputTemplate" to "{date}-$id.md",
            ),
            "memoryOff" to true,
        )
    }

    private fun pinnedStep(instruction: String, tool: JSONObject): JSONObject =
        json("instruction" to instruction, "tool" to tool, "toolPinned" to true)

    private fun localStep(instruction: String, local: JSONObject): JSONObject =
        json("instruction" to instruction, "local" to local)

    private fun indices(values: List<Int>): JSONArray = JSONArray(values)

    private fun copy(source: JSONObject?, vararg omitted: String): JSONObject {
        val result = JSONObject()
        source?.keys()?.forEach { key ->
            if (key !in omitted) result.put(key, source.get(key))
        }
        return result
    }

    private fun json(vararg fields: Pair<String, Any>): JSONObject {
        val result = JSONObject()
        for ((key, value) in fields) result.put(key, value)
        return result
    }
}
