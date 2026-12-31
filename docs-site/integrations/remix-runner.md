# Authorizing a Runner

::: info On main after 2.10.0
If **Connected apps → Runners** is absent, check the [installed version](/operations/upgrading#on-main-after-2-10-0). Already connected? [Choose a model and run a job](/integrations/runner-jobs).
:::

[Remix Runner](https://github.com/ShinChven/remix-runner) is a separate program that runs models on your own computer, or on a Google Colab GPU, and saves the results to your project albums. Before it can take jobs, it needs access to your account. This page covers giving it access, renewing it, and taking it away. Installing the program and downloading models is covered in [its README](https://github.com/ShinChven/remix-runner#readme).

There are two ways to connect a runner:

| | Through a link | With a client ID and secret |
| :--- | :--- | :--- |
| **How** | The runner shows a link; you open it and choose **Authorize** | You create the credential in Remix Studio and give it to the runner |
| **Access ends** | After the time you choose, 30 days by default | Never |
| **Best for** | Your own computers, and Colab | Machines that must start without anyone there |

The runner only makes outgoing connections, so nothing on its side needs to be open to the internet.

## Authorize through a link

1. On the machine, connect the runner to your server:

   ```bash
   remix-runner register --server https://studio.example.com
   ```

2. It shows a link. Open it in any browser, on this machine or another one, and sign in if asked.
3. Check that the name and hardware on the page are those of the machine you are connecting.
4. Under **Access ends after**, choose 7 days, 30 days, 90 days, 1 year or never.
5. Choose **Authorize**. The runner notices within a few seconds and saves its own credential.
6. Go online:

   ```bash
   remix-runner start
   ```

You can also skip `register`: `remix-runner start --server https://studio.example.com` shows the same link when the runner has no access yet, then goes online by itself once you authorize it.

A link works once and for 30 minutes. If it expires before you open it, the runner shows a new one and keeps waiting. **Cancel** on the page declines the request and ends the wait.

::: warning Only authorize a runner you just started
Anyone can start a runner and send you its link. If you authorize it, that machine receives your jobs, with their prompts and reference files. If you did not start it yourself, choose **Cancel**.
:::

### On Google Colab

Open **Connected apps → Runners → Add runner → Google Colab** and copy the cell shown there. It already contains your server's address and holds no secret, so sharing the notebook gives nothing away.

Run the cell and open the link in its output. The model downloads while the runner waits for you, and it takes jobs once both are done. Remix Studio must be open at a public `https://` address, because Colab cannot reach a local one.

Every Colab session starts on an empty machine, so authorize it again each time. A new session takes over your earlier Colab runner if that one is offline, so they do not pile up in the list.

## Use a client ID and secret

1. Open **Connected apps → Runners → Add runner** and choose **Use a client ID and secret**.
2. Name the runner and choose **Create**.
3. Copy the secret. It is shown only once.
4. On the machine, run the command shown in the dialog and enter the secret when asked:

   ```bash
   remix-runner register --server https://studio.example.com --client-id runner_…
   ```

For a machine where nobody can type, set `REMIX_RUNNER_SERVER`, `REMIX_RUNNER_CLIENT_ID` and `REMIX_RUNNER_CLIENT_SECRET` in its environment instead.

Each credential is for one machine at a time. Add another runner for a second machine.

## When access ends

**Connected apps → Runners** shows **Access until** with the date. The runner itself warns during the last three days. After that, the list shows **Access expired** and the runner can no longer sign in.

To renew it, authorize it again on the same machine:

- Run `remix-runner start`, which shows a new link, or `remix-runner register`.
- If it runs as a background service on a Mac, run `remix-runner register`. The service goes online again within two minutes.

It stays the same runner in your list. You can renew before access ends too, but the old secret stops working at once, so a job that is running goes back to the queue.

## Start and end frames

::: info Not in a release yet
This needs a Remix Studio newer than 2.10.0, and a runner that has one of the models below. The commands are for a Mac with Apple Silicon. The [Runner's model list](https://github.com/ShinChven/remix-runner/blob/main/docs/models.md) has the NVIDIA versions, which are untested.
:::

A start and end frame model makes a video that opens on one picture and closes on another. To use it:

1. Download one of these models on the Mac, then restart the runner:
   - MiniMax H3, about 36 GB: `remix-runner models deploy minimax-h3-video@flash-frames-int8`
   - LTX-2.5, about 26 GB: `remix-runner models deploy ltx-2.5-video@int4`
2. In a **video** project, choose the provider **Remix Runner** and the model **MiniMax H3 Video Flash Start/End Frame** or **LTX-2.5 Video**.
3. Add your pictures to the workflow. The first image is the start frame and the second is the end frame. With one image, it is the start frame, or the end frame if you set **Use a single image as** to **End frame** in the project settings.
4. Write what happens between them as the prompt, then generate. The video in the album opens on your first picture.

Choose two pictures the scene can move between in the length of the clip, such as the same place a moment later. If they are too different, the video can cut from one to the other. A longer clip or a closer pair helps.

A picture of another shape than the video is cropped around its middle. A job with three or more images, or with video or audio files, fails before it reaches the runner; remove the extra files and retry.

The other MiniMax H3 video model, without **Start/End Frame** in its name, takes up to 9 images as references. It can open on a scene close to a reference, but it does not promise to.

## Take access away

In **Connected apps → Runners**, open the runner's menu:

- **Pause** stops new jobs and keeps the runner's access.
- **Get a new secret** ends the current credential and gives you a new one, which does not expire. Use it if the secret may have leaked.
- **Remove** ends the runner's access for good.

After **Get a new secret** or **Remove**, the machine is cut off at once and its current job goes back to the queue.

## What a runner can do

A runner can take jobs from your projects, with their prompts and reference files, and save the results to your albums. It cannot open your libraries, albums, settings or provider keys, and it never receives another user's jobs.

The link alone does not give access: the credential goes only to the program that asked for it. Remix Studio stores only a hash of the secret. On a Mac the runner keeps its secret in the Keychain; elsewhere it is in `~/.config/remix-runner/secret.json`, readable only by your account on that machine.

## Troubleshooting

| What you see | What to do |
| :--- | :--- |
| "This link no longer works" | It was already used, or is older than 30 minutes. Use the newest link the runner shows, or run `remix-runner register` again. |
| The runner says the server "cannot authorize runners from a link yet" | Update Remix Studio, or connect with a client ID and secret. |
| "This runner's access has expired" | Authorize it again; see [When access ends](#when-access-ends). |
| The page says you can have at most a number of runners | Remove one you no longer use, or ask your administrator to raise **Runners per user**. |
| "This runner was disabled by the administrator" | Ask your administrator. |
| Too many requests | Wait ten minutes. New links are limited per network address. Behind a reverse proxy, set [`TRUST_PROXY`](/guide/configuration) so that all users do not count as one. |
